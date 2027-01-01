// Write support: builds operations for Notion's internal saveTransactionsFanout endpoint.
// Formats were taken from requests the web app sends (2026-10-05). Property values use the
// classic decoration arrays; the server keeps them in sync with crdt_data.
import { randomBytes, randomUUID } from 'node:crypto'
import type { NotionAPI } from 'notion-client'
import { getBlockValue, parsePageId } from 'notion-utils'

export type Op = {
  pointer: { table: string; id: string; spaceId: string }
  path: string[]
  command: string
  args: unknown
  [extra: string]: unknown
}

export const writeSpaceIds = new Set(
  (process.env.NOTION_WRITE_SPACE_IDS ?? '').split(',').map(s => s.trim()).filter(Boolean),
)

export function assertWritable(spaceId: string | undefined) {
  if (!spaceId || !writeSpaceIds.has(spaceId)) {
    throw new Error(`このワークスペース（space_id: ${spaceId ?? '不明'}）への書き込みは許可されていません。NOTION_WRITE_SPACE_IDS に追加してください。`)
  }
}

export const API_BASE_URL = process.env.NOTION_API_BASE_URL || 'https://app.notion.com/api/v3'
const ORIGIN = new URL(API_BASE_URL).origin

// Headers the web app sends on every API call (the cookie and x-notion-active-user-header come from notion-client)
export const browserHeaders: Record<string, string> = {
  'User-Agent':
    process.env.NOTION_USER_AGENT ||
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36',
  Accept: '*/*',
  'Accept-Language': 'ja,en-US;q=0.9,en;q=0.8',
  Origin: ORIGIN,
  Referer: `${ORIGIN}/`,
  'notion-audit-log-platform': 'web',
}

// The web app sends its build version (e.g. 23.13.20261022.2355) with writes. It changes almost daily,
// so read it from the login page once per process instead of hard-coding it
let clientVersion: Promise<string | undefined> | undefined
const getClientVersion = () =>
  (clientVersion ??= process.env.NOTION_CLIENT_VERSION
    ? Promise.resolve(process.env.NOTION_CLIENT_VERSION)
    : fetch(`${ORIGIN}/login`, { headers: { 'User-Agent': browserHeaders['User-Agent'] } })
        .then(r => r.text())
        .then(html => html.match(/version[=:]"(\d+\.\d+\.\d+\.\d+)"/)?.[1])
        .catch(() => undefined))

// Checks that the pages and people newly mentioned exist, and adds the page's space, which the web app stores too.
// Notion accepts any id, which would leave a broken mention
async function completeMentions(notion: NotionAPI, operations: Op[]) {
  const marks: any[][] = []
  const scan = (v: unknown): void => {
    if (Array.isArray(v) && newMentions.has(v)) marks.push(v)
    else if (v && typeof v === 'object') Object.values(v).forEach(scan)
  }
  scan(operations.map(o => o.args))
  const idsOf = (kind: string) => [...new Set(marks.filter(m => m[0] === kind).map(m => m[1] as string))]
  const pages = idsOf('p')
  if (pages.length) {
    const res: any = await notion.getBlocks(pages)
    for (const id of pages) {
      const b: any = getBlockValue(res?.recordMap?.block?.[id])
      if (!b || b.alive === false) throw new Error(`メンションするページが見つかりません（削除済みか、権限がないか、ID が違う可能性があります）: ${id}`)
      if (b.type !== 'page' && b.type !== 'collection_view_page') throw new Error(`メンションできるのはページだけです（${b.type}）: ${id}`)
      for (const m of marks) if (m[0] === 'p' && m[1] === id && m.length === 2) m.push(b.space_id)
    }
  }
  const users = idsOf('u')
  if (users.length) {
    const res: any = await notion.getUsers(users)
    const missing = users.filter((_, i) => !getBlockValue(res?.results?.[i]))
    if (missing.length) throw new Error(`メンションするユーザーが見つかりません: ${missing.join(', ')}`)
  }
}

// One request = one transaction, so a failure never leaves half of the blocks behind
export async function submit(notion: NotionAPI, spaceId: string, operations: Op[], action: string) {
  await completeMentions(notion, operations)
  const version = await getClientVersion()
  await notion.fetch({
    endpoint: 'saveTransactionsFanout',
    body: {
      requestId: randomUUID(),
      transactions: [{ id: randomUUID(), spaceId, debug: { userAction: `notion-mcp-local.${action}` }, operations }],
    },
    headers: { 'x-notion-space-id': spaceId, ...(version ? { 'notion-client-version': version } : {}) },
    // Retrying a write that may have reached the server could apply it twice
    ofetchOptions: { retry: 0 },
  })
}

// Take a page out of the trash, as the web app does. The server puts it back where it was
export async function restorePage(notion: NotionAPI, spaceId: string, id: string) {
  const version = await getClientVersion()
  await notion.fetch({
    endpoint: 'restoreRecord',
    body: { pointer: { table: 'block', id, spaceId } },
    headers: { 'x-notion-space-id': spaceId, ...(version ? { 'notion-client-version': version } : {}) },
    ofetchOptions: { retry: 0 },
  })
}

export const stamp = (userId: string) => {
  const now = Date.now()
  return {
    created_time: now,
    created_by_table: 'notion_user',
    created_by_id: userId,
    last_edited_time: now,
    last_edited_by_table: 'notion_user',
    last_edited_by_id: userId,
  }
}

const editedOp = (table: string, id: string, spaceId: string, userId: string): Op => ({
  pointer: { table, id, spaceId },
  path: [],
  command: 'update',
  args: { last_edited_time: Date.now(), last_edited_by_table: 'notion_user', last_edited_by_id: userId },
})

// ---- Markdown → blocks (the reverse of render.ts)

type NewBlock = { type: string; properties?: Record<string, unknown>; format?: Record<string, unknown>; children: NewBlock[] }

// Inline Markdown → Notion decorations: [["text", [["b"], ["a", url]]], ...]. Same marks render.ts writes back out
// A link's text may hold brackets of its own, one level deep: [[Tag] Title](url)
// A mention: @[title](notion:ID), @[name](user:ID) or @[2026-12-31](date). The title may hold any brackets
const INLINE = /`([^`]+)`|@\[((?:(?!\]\().)*)\]\((?:(notion|user):([0-9a-f]{8}-?(?:[0-9a-f]{4}-?){3}[0-9a-f]{12})|date)\)|\[((?:[^[\]]|\[[^[\]]*\])+)\]\(([^)\s]+)\)|\*\*(\*[^*]+\*|.+?)\*\*|~~(.+?)~~|\*([^*\s](?:[^*]*[^*\s])?)\*|(?<![\p{L}\p{N}])_([^_\s](?:[^_]*[^_\s])?)_(?![\p{L}\p{N}])/gu

// Marks of mentions written here, as opposed to ones already in Notion; submit() checks and completes these
const newMentions = new WeakSet<unknown[]>()

function mention(label: string, kind?: string, id?: string): unknown[] {
  const mark =
    kind && id ? [kind === 'user' ? 'u' : 'p', parsePageId(id, { uuid: true })] : ['d', dateValue(label, '日付のメンション')]
  newMentions.add(mark)
  return mark
}

export function inline(s: string, marks: unknown[][] = []): unknown[][] {
  const out: unknown[][] = []
  const push = (t: string, m: unknown[][]) => {
    if (!t) return
    const last = out[out.length - 1]
    // Merge neighbours with the same marks so plain text stays one segment
    if (last && t !== '‣' && JSON.stringify(last[1] ?? []) === JSON.stringify(m)) last[0] += t
    else out.push(m.length ? [t, m] : [t])
  }
  let pos = 0
  for (const m of s.matchAll(INLINE)) {
    push(s.slice(pos, m.index), marks)
    if (m[1] !== undefined) push(m[1], [...marks, ['c']])
    // The mention goes first: marks are applied in order when reading, and it replaces the text
    else if (m[2] !== undefined) push('‣', [mention(m[2], m[3]?.toLowerCase(), m[4]), ...marks])
    else if (m[5] !== undefined) for (const seg of inline(m[5], [...marks, ['a', m[6]]])) push(seg[0] as string, (seg[1] as unknown[][]) ?? [])
    else {
      const [inner, mark] = m[7] !== undefined ? [m[7], 'b'] : m[8] !== undefined ? [m[8], 's'] : [m[9] ?? m[10], 'i']
      for (const seg of inline(inner, [...marks, [mark]])) push(seg[0] as string, (seg[1] as unknown[][]) ?? [])
    }
    pos = m.index! + m[0].length
  }
  push(s.slice(pos), marks)
  return out
}

const titled = (type: string, s: string) => ({ type, properties: { title: inline(s) } })

const LINE_RULES: Array<[RegExp, (m: RegExpMatchArray) => Omit<NewBlock, 'children'>]> = [
  [/^####\s+(.*)$/, m => titled('header_4', m[1])],
  [/^###\s+(.*)$/, m => titled('sub_sub_header', m[1])],
  [/^##\s+(.*)$/, m => titled('sub_header', m[1])],
  [/^#\s+(.*)$/, m => titled('header', m[1])],
  [/^[-*]\s+\[([ xX])\]\s+(.*)$/, m => ({ type: 'to_do', properties: { title: inline(m[2]), ...(m[1] !== ' ' && { checked: [['Yes']] }) } })],
  [/^[-*]\s+(.*)$/, m => titled('bulleted_list', m[1])],
  [/^\d+[.)]\s+(.*)$/, m => titled('numbered_list', m[1])],
  [/^>\s?(.*)$/, m => titled('quote', m[1])],
  [/^(-{3,}|\*{3,})$/, () => ({ type: 'divider' })],
]

// | a | b | → ["a", "b"]; "\|" stays a literal pipe (render.ts escapes pipes in cells that way)
const tableCells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map(c => c.trim().replace(/\\\|/g, '|'))

const TABLE_SEPARATOR = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/

// Notion table: format lists the column ids; each table_row child holds one cell per column id
function tableBlock(lines: string[]): NewBlock {
  const hasHeader = lines.length > 1 && TABLE_SEPARATOR.test(lines[1].trim())
  const rows = lines.filter((_, i) => !(hasHeader && i === 1)).map(tableCells)
  const width = Math.max(...rows.map(r => r.length))
  const columns = Array.from({ length: width }, () => randomUUID().slice(0, 8))
  return {
    type: 'table',
    format: { table_block_column_order: columns, table_block_column_header: hasHeader },
    children: rows.map(r => ({
      type: 'table_row',
      properties: Object.fromEntries(columns.map((c, i) => [c, inline(r[i] ?? '')])),
      children: [],
    })),
  }
}

const LIST_TYPES = new Set(['bulleted_list', 'numbered_list', 'to_do'])

// Notion stores code languages by display name
const LANGUAGES: Record<string, string> = {
  '': 'Plain Text', text: 'Plain Text', txt: 'Plain Text', ts: 'TypeScript', typescript: 'TypeScript', tsx: 'TypeScript',
  js: 'JavaScript', javascript: 'JavaScript', jsx: 'JavaScript', py: 'Python', python: 'Python', sh: 'Shell', shell: 'Shell',
  zsh: 'Shell', bash: 'Bash', json: 'JSON', sql: 'SQL', yaml: 'YAML', yml: 'YAML', md: 'Markdown', markdown: 'Markdown',
  html: 'HTML', css: 'CSS', diff: 'Diff', dockerfile: 'Docker', docker: 'Docker', go: 'Go', java: 'Java', mermaid: 'Mermaid',
}

export function markdownToBlocks(md: string): NewBlock[] {
  const top: NewBlock[] = []
  // Nesting by indentation (2 spaces or a tab per level), only under list items
  const stack: Array<{ indent: number; block: NewBlock }> = []
  const lines = md.replace(/\r\n?/g, '\n').split('\n')
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]
    if (!raw.trim()) {
      stack.length = 0
      continue
    }
    const indent = raw.match(/^[ \t]*/)![0].replace(/\t/g, '  ').length
    const line = raw.trim()
    let nb: NewBlock
    const fence = line.match(/^```(.*)$/)
    if (fence) {
      const body: string[] = []
      while (++i < lines.length && !lines[i].trim().startsWith('```')) body.push(lines[i])
      nb = { type: 'code', properties: { title: [[body.join('\n')]], language: [[LANGUAGES[fence[1].trim().toLowerCase()] ?? 'Plain Text']] }, children: [] }
    } else if (line.startsWith('|')) {
      const rows = [line]
      while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) rows.push(lines[++i].trim())
      nb = tableBlock(rows)
    } else {
      const rule = LINE_RULES.find(([re]) => re.test(line))
      nb = rule ? { ...rule[1](line.match(rule[0])!), children: [] } : { ...titled('text', line), children: [] }
    }
    while (stack.length && stack[stack.length - 1].indent >= indent) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent && LIST_TYPES.has(parent.block.type)) parent.block.children.push(nb)
    else {
      stack.length = 0
      top.push(nb)
    }
    if (LIST_TYPES.has(nb.type)) stack.push({ indent, block: nb })
  }
  return top
}

// Operations that create blocks and add them to parent.content in order: at the end, after `after`, or before
// `before` (the first one goes before it, the rest follow the first)
export function blockOps(
  blocks: NewBlock[],
  parentId: string,
  spaceId: string,
  userId: string,
  after?: string,
  before?: string,
): Op[] {
  const ops: Op[] = []
  let prev = after
  for (const b of blocks) {
    const id = randomUUID()
    const place: Op = prev
      ? { pointer: { table: 'block', id: parentId, spaceId }, path: ['content'], command: 'listAfter', args: { after: prev, id } }
      : before
        ? { pointer: { table: 'block', id: parentId, spaceId }, path: ['content'], command: 'listBefore', args: { before, id } }
        : { pointer: { table: 'block', id: parentId, spaceId }, path: ['content'], command: 'listAfter', args: { id } }
    ops.push(
      {
        pointer: { table: 'block', id, spaceId },
        path: [],
        command: 'set',
        args: {
          id,
          type: b.type,
          ...(b.properties && { properties: b.properties }),
          ...(b.format && { format: b.format }),
          parent_id: parentId,
          parent_table: 'block',
          alive: true,
          space_id: spaceId,
          ...stamp(userId),
        },
      },
      place,
    )
    if (prev || before) prev = id
    if (b.children.length) ops.push(...blockOps(b.children, id, spaceId, userId))
  }
  return ops
}

export function appendOps(md: string, parentId: string, spaceId: string, userId: string, after?: string, before?: string): Op[] {
  const blocks = markdownToBlocks(md)
  if (!blocks.length) throw new Error('追加する内容が空です。')
  return [...blockOps(blocks, parentId, spaceId, userId, after, before), editedOp('block', parentId, spaceId, userId)]
}

// Block types that markdownToBlocks can produce, i.e. that a replace can rebuild
export const REBUILDABLE_TYPES = new Set([
  'text', 'header', 'sub_header', 'sub_sub_header', 'header_4', 'bulleted_list', 'numbered_list', 'to_do', 'quote', 'code', 'divider', 'table', 'table_row',
])

// Inline marks that inline() can produce. Others (equations, colors, comments) are lost on rebuild
const REBUILDABLE_MARKS = new Set(['b', 'i', 'c', 's', 'a'])

// The marks among these texts that a rebuild loses, given the texts that take their place. A mention survives when the
// new text has the same one. A date with settings that Markdown can't carry (a reminder, a display format) never matches
export function lostMarks(old: unknown[], next: unknown[]): unknown[][] {
  const marksOf = (segs: unknown[]) => (segs as Segment[]).flatMap(([, marks]) => marks ?? [])
  const key = (m: any[]) => (m[0] === 'd' ? JSON.stringify(Object.entries(m[1] ?? {}).sort()) : m[0] + m[1])
  const isMention = (m: unknown[]) => ['p', 'u', 'd'].includes(m[0] as string)
  const kept = new Set(marksOf(next).filter(isMention).map(key))
  return marksOf(old).filter(m => (isMention(m) ? !kept.has(key(m)) : !REBUILDABLE_MARKS.has(m[0] as string)))
}

// Every segment of text in new blocks, nested ones and table cells included
export const segmentsOf = (blocks: NewBlock[]): unknown[] =>
  blocks.flatMap(b => [...(b.type === 'table_row' ? Object.values(b.properties ?? {}) : [b.properties?.title ?? []]).flat(), ...segmentsOf(b.children)])

// Soft delete, as the web app does: alive = false, then off the parent's content.
// The records stay, so pages can be restored from the trash and blocks from page history
export function deleteOps(
  targets: Array<{ id: string; parentId: string; parentTable: string }>,
  spaceId: string,
  userId: string,
): Op[] {
  const ops: Op[] = []
  const parents = new Map<string, string>()
  for (const t of targets) {
    ops.push({ pointer: { table: 'block', id: t.id, spaceId }, path: [], command: 'update', args: { alive: false } })
    if (t.parentTable === 'block') {
      ops.push({ pointer: { table: 'block', id: t.parentId, spaceId }, path: ['content'], command: 'listRemove', args: { id: t.id } })
    }
    ops.push(editedOp('block', t.id, spaceId, userId))
    parents.set(t.parentId, t.parentTable)
  }
  for (const [id, table] of parents) ops.push(editedOp(table, id, spaceId, userId))
  return ops
}

// Move a page under another page (at the end of its body) or into a database. Its body, properties and comments stay on it
export function movePageOps(
  page: { id: string; parentId: string; parentTable: string },
  to: { id: string; table: 'block' | 'collection' },
  spaceId: string,
  userId: string,
): Op[] {
  const ops: Op[] = []
  if (page.parentTable === 'block') {
    ops.push({ pointer: { table: 'block', id: page.parentId, spaceId }, path: ['content'], command: 'listRemove', args: { id: page.id } })
  }
  ops.push({
    pointer: { table: 'block', id: page.id, spaceId },
    path: [],
    command: 'update',
    args: { parent_id: to.id, parent_table: to.table, alive: true },
  })
  if (to.table === 'block') {
    ops.push({ pointer: { table: 'block', id: to.id, spaceId }, path: ['content'], command: 'listAfter', args: { id: page.id } })
  }
  return [...ops, editedOp(page.parentTable, page.parentId, spaceId, userId), editedOp(to.table, to.id, spaceId, userId)]
}

// ---- Database properties

export type PropInput = string | number | boolean | string[]

export type SchemaProp = { name: string; type: string; options?: Array<{ id: string; value: string }> }
export type User = { id: string; name: string; email?: string }

const READ_ONLY_TYPES = new Set([
  'formula', 'rollup', 'button', 'created_time', 'created_by', 'last_edited_time', 'last_edited_by', 'auto_increment_id', 'unique_id', 'verification',
])

const asList = (v: PropInput): string[] =>
  Array.isArray(v) ? v.map(String) : String(v).split(',').map(s => s.trim()).filter(Boolean)

// Joins inline references (‣ mentions) with commas, as the web app stores them
const refs = (items: unknown[][]) => items.flatMap((d, i) => (i ? [[','], ['‣', [d]]] : [['‣', [d]]]))

// Time zone for times written without one, and for date filters: NOTION_TIME_ZONE, else this machine's zone
export const defaultTimeZone = () => process.env.NOTION_TIME_ZONE || Intl.DateTimeFormat().resolvedOptions().timeZone

const DATE_PART = String.raw`(\d{4}-\d{2}-\d{2})(?:[ T](\d{1,2}:\d{2}))?`
const DATE_RE = new RegExp(String.raw`^${DATE_PART}(?:\s*(?:→|\.\.|~)\s*${DATE_PART})?\s*(?:[（(]([^）)]+)[）)])?$`)

// "YYYY-MM-DD", "YYYY-MM-DD HH:mm", ranges joined by .. / → / ~, and an optional "（Area/City）" zone at the end,
// i.e. what render.ts prints. Notion keeps times with a zone, so a time without one gets defaultTimeZone()
export function dateValue(s: string, name: string): Record<string, string> {
  const m = s.trim().match(DATE_RE)
  if (!m) {
    throw new Error(
      `「${name}」は YYYY-MM-DD か YYYY-MM-DD HH:mm で指定してください（範囲は .. でつなぐ。タイムゾーンは末尾に（Asia/Tokyo）のように付ける）: ${s}`,
    )
  }
  const [, startDate, startTime, endDate, endTime, zone] = m
  const pad = (t?: string) => t?.padStart(5, '0')
  const hasTime = Boolean(startTime || endTime)
  const timeZone = zone?.trim() || defaultTimeZone()
  if (hasTime) {
    try {
      new Intl.DateTimeFormat('en', { timeZone })
    } catch {
      throw new Error(`「${name}」のタイムゾーン「${timeZone}」が分かりません。Asia/Tokyo のような名前で指定してください。`)
    }
  }
  return {
    type: (hasTime ? 'datetime' : 'date') + (endDate ? 'range' : ''),
    start_date: startDate,
    ...(startTime && { start_time: pad(startTime)! }),
    ...(endDate && { end_date: endDate }),
    ...(endTime && { end_time: pad(endTime)! }),
    ...(hasTime && { time_zone: timeZone }),
  }
}

function propertyValue(p: SchemaProp, v: PropInput, ctx: { spaceId: string; users: User[] }): unknown {
  const s = String(v)
  switch (p.type) {
    case 'text':
      // Same inline Markdown as the body (bold, links, ...), which is also what reading prints
      return s ? inline(s) : []
    case 'title':
    case 'url':
    case 'email':
    case 'phone_number':
      return s ? [[s]] : []
    case 'number':
      if (s && Number.isNaN(Number(s))) throw new Error(`「${p.name}」は数値で指定してください: ${s}`)
      return s ? [[String(Number(s))]] : []
    case 'checkbox':
      return [[v === true || /^(true|yes|1|on)$/i.test(s) ? 'Yes' : 'No']]
    case 'select':
    case 'status':
    case 'multi_select': {
      const values = p.type === 'multi_select' ? asList(v) : s ? [s] : []
      const known = (p.options ?? []).map(o => o.value)
      // Adding new options is not supported; it would change the database schema
      const unknown = values.filter(x => !known.includes(x))
      if (unknown.length) throw new Error(`「${p.name}」に選択肢「${unknown.join('」「')}」はありません。選べる値: ${known.join(' / ') || '(なし)'}`)
      return values.length ? [[values.join(',')]] : []
    }
    case 'date': {
      if (!s) return []
      return [['‣', [['d', dateValue(s, p.name)]]]]
    }
    case 'person':
      return refs(asList(v).map(x => ['u', resolveUser(x, ctx.users, p.name)]))
    case 'relation':
      return refs(
        asList(v).map(x => {
          const id = parsePageId(x, { uuid: true })
          if (!id) throw new Error(`「${p.name}」はページの URL か ID で指定してください: ${x}`)
          return ['p', id, ctx.spaceId]
        }),
      )
    default:
      throw new Error(`「${p.name}」（${p.type}）の書き込みには対応していません。`)
  }
}

export function resolveUser(x: string, users: User[], propName: string): string {
  const id = parsePageId(x, { uuid: true })
  if (id && /^[0-9a-f-]{32,36}$/i.test(x.trim())) return id
  const hits = users.filter(u => u.name === x || u.email === x)
  if (hits.length === 1) return hits[0].id
  const known = users.map(u => u.name).join(' / ')
  throw new Error(
    hits.length
      ? `「${propName}」の「${x}」に当てはまるユーザーが複数います。ユーザー ID で指定してください。`
      : `「${propName}」の「${x}」が見つかりません。このデータベースに出てくるユーザー: ${known || '(なし)'}。ほかの人はユーザー ID で指定してください。`,
  )
}

// Names that also mean the title column. Some DBs leave the title column's name empty,
// while render.ts heads it "タイトル"; an exact column name still wins over these
const TITLE_ALIASES = new Set(['タイトル', 'title'])

const columnLabel = (p: SchemaProp) => (p.type === 'title' && !p.name ? '（タイトル）' : p.name)

// Column by name. Names can have stray spaces around them, so fall back to a trimmed match when only one fits
export function findColumn(schema: Record<string, SchemaProp>, name: string): [string, SchemaProp] {
  const columns = Object.entries(schema)
  const trimmed = columns.filter(([, p]) => (p.name ?? '').trim() === name.trim())
  const entry =
    columns.find(([, p]) => p.name === name) ??
    (TITLE_ALIASES.has(name.trim().toLowerCase()) ? columns.find(([, p]) => p.type === 'title') : undefined) ??
    (trimmed.length === 1 ? trimmed[0] : undefined)
  if (!entry) throw new Error(`プロパティ「${name}」はありません。あるもの: ${Object.values(schema).map(columnLabel).join(' / ')}`)
  return entry
}

// Maps { property name: value } to { property id: decorations }
export function propertyMap(
  schema: Record<string, SchemaProp>,
  input: Record<string, PropInput>,
  ctx: { spaceId: string; users: User[] },
): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [name, v] of Object.entries(input)) {
    const [propId, p] = findColumn(schema, name)
    if (READ_ONLY_TYPES.has(p.type)) throw new Error(`「${name}」（${p.type}）は自動で決まるため書き込めません。`)
    out[propId] = propertyValue(p, v, ctx)
  }
  return out
}

// Property values go through updateBlockPropertyValue, as the web app does; a plain path `set`
// is rejected (400) on blocks in the CRDT format
const propertyOps = (rowId: string, spaceId: string, properties: Record<string, unknown>): Op[] =>
  Object.entries(properties).map(([propId, value]) => {
    const pointer = { table: 'block', id: rowId, spaceId }
    return {
      pointer,
      path: ['properties', propId],
      command: 'updateBlockPropertyValue',
      args: { primitiveOp: { command: 'set', args: value } },
      blockPropertyValueExpectedVersions: {},
      additionalUpdatedPointers: [pointer],
    }
  })

export function createRowOps(
  collectionId: string,
  spaceId: string,
  userId: string,
  properties: Record<string, unknown>,
  body?: string,
): { rowId: string; ops: Op[] } {
  const rowId = randomUUID()
  const ops: Op[] = [
    {
      pointer: { table: 'block', id: rowId, spaceId },
      path: [],
      command: 'set',
      args: {
        id: rowId,
        type: 'page',
        parent_id: collectionId,
        parent_table: 'collection',
        alive: true,
        space_id: spaceId,
        ...stamp(userId),
      },
    },
    ...propertyOps(rowId, spaceId, properties),
  ]
  if (body?.trim()) ops.push(...blockOps(markdownToBlocks(body), rowId, spaceId, userId))
  return { rowId, ops }
}

export function updateRowOps(rowId: string, spaceId: string, userId: string, properties: Record<string, unknown>): Op[] {
  return [...propertyOps(rowId, spaceId, properties), editedOp('block', rowId, spaceId, userId)]
}

// A plain child page (not a database row) at the end of the parent page, with its body under it.
// The title goes in properties.title like any new block; the server syncs it into crdt_data
export function createPageOps(
  parentId: string,
  spaceId: string,
  userId: string,
  title: string,
  body?: string,
): { pageId: string; ops: Op[] } {
  const children = body?.trim() ? markdownToBlocks(body) : []
  const ops = blockOps([{ type: 'page', properties: { title: [[title]] }, children }], parentId, spaceId, userId)
  return { pageId: ops[0].pointer.id, ops: [...ops, editedOp('block', parentId, spaceId, userId)] }
}

// Renaming a plain page: only its title, the one property it has
export const renamePageOps = (pageId: string, spaceId: string, userId: string, title: string): Op[] =>
  updateRowOps(pageId, spaceId, userId, { title: [[title]] })

// ---- Tables. Cells live on table_row blocks, keyed by the column ids in the table's
// format.table_block_column_order. A cell is written like a DB property (updateRowOps)

// A new row with one inline-Markdown cell per column (missing cells are left empty), after `after` or at the end
export function addTableRowOps(
  tableId: string,
  columns: string[],
  cells: string[],
  spaceId: string,
  userId: string,
  after?: string,
): Op[] {
  const properties = Object.fromEntries(columns.map((c, i) => [c, cellValue(cells[i] ?? '')]))
  return [
    ...blockOps([{ type: 'table_row', properties, children: [] }], tableId, spaceId, userId, after),
    editedOp('block', tableId, spaceId, userId),
  ]
}

// Inline Markdown per line, joined with "\n" segments (a cell's line breaks)
export const cellValue = (text: string): unknown[][] =>
  text.split('\n').flatMap((line, i) => (i ? [['\n'], ...inline(line)] : inline(line)))

// ---- Replacing part of a block's text. The block, its other text, and comments on it stay as they are

type Segment = [string, unknown[][]?]

// Characters standing in for a mention (‣) or an equation (⁍); what they show is in the marks
const PLACEHOLDER_MARKS = new Set(['p', 'u', 'd', 'e'])

const plain = (segs: Segment[]) => segs.map(([t]) => t).join('')

// Same text and marks in one canonical form, however the text is split into segments
export const canonical = (segs: Segment[]): string => {
  const out: Array<[string, string]> = []
  for (const [t, marks] of segs) {
    if (!t) continue
    const m = JSON.stringify((marks ?? []).map(x => JSON.stringify(x)).sort())
    const last = out[out.length - 1]
    if (last?.[1] === m) last[0] += t
    else out.push([t, m])
  }
  return JSON.stringify(out)
}

// The new text takes the formatting the replaced text had throughout, and every comment on it, so a comment stays
// attached. literal: the new text is not Markdown (code)
export function replaceText(current: Segment[], oldText: string, newText: string, literal: boolean): Segment[] {
  const full = plain(current)
  const at = full.indexOf(oldText)
  const shown = full.length > 500 ? `${full.slice(0, 500)}…` : full
  if (at < 0) {
    throw new Error(`「${oldText}」が見つかりません。書式の記号（** や [ ](URL) など）を除いた文字のとおりに指定してください（メンションと数式は指定できません）。今の文字:\n${shown}`)
  }
  if (full.indexOf(oldText, at + 1) >= 0) throw new Error(`「${oldText}」が複数あります。前後の文字を含めて、1か所に決まるように指定してください。今の文字:\n${shown}`)
  const end = at + oldText.length
  const before: Segment[] = []
  const hit: Segment[] = []
  const after: Segment[] = []
  let pos = 0
  for (const [t, marks] of current) {
    const cut = (from: number, to: number, into: Segment[]) => {
      const part = t.slice(Math.max(0, from - pos), Math.max(0, to - pos))
      if (part) into.push(marks?.length ? [part, marks] : [part])
    }
    cut(0, at, before)
    cut(at, end, hit)
    cut(end, Infinity, after)
    pos += t.length
  }
  if (hit.some(([, marks]) => marks?.some(m => PLACEHOLDER_MARKS.has(m[0] as string)))) {
    throw new Error('メンションや数式を含む範囲は書き換えられません。')
  }
  const key = (m: unknown[]) => JSON.stringify(m)
  const inherited = new Map<string, unknown[]>()
  for (const [, marks] of hit) {
    for (const m of marks ?? []) {
      if (m[0] === 'm' || hit.every(([, ms]) => ms?.some(x => key(x) === key(m)))) inherited.set(key(m), m)
    }
  }
  const added = (literal ? [[newText]] : cellValue(newText)) as Segment[]
  const middle = added
    .filter(([t]) => t)
    .map(([t, marks = []]): Segment => {
      const own = new Set(marks.map(m => m[0]))
      const all = [...marks, ...[...inherited.values()].filter(m => m[0] === 'm' || !own.has(m[0]))]
      return all.length ? [t, all] : [t]
    })
  const result = [...before, ...middle, ...after]
  const threads = (segs: Segment[]) => new Set(segs.flatMap(([, ms]) => (ms ?? []).filter(m => m[0] === 'm').map(m => m[1])))
  const kept = threads(result)
  if ([...threads(current)].some(id => !kept.has(id))) {
    throw new Error('コメントの付いた文字がすべて消えるため、書き換えませんでした。new_text を空にしないか、範囲を変えてください。')
  }
  return result
}

// ---- Comments (shapes from the web app's request when commenting, 2026-10-09)

// A comment in an existing thread. The text uses the classic decoration arrays, so inline Markdown works
export function commentOps(discussionId: string, text: string, spaceId: string, userId: string): Op[] {
  const id = randomUUID()
  const now = Date.now()
  const pointer = { table: 'comment', id, spaceId }
  return [
    {
      pointer,
      path: [],
      command: 'set',
      args: {
        id,
        parent_id: discussionId,
        parent_table: 'discussion',
        alive: true,
        space_id: spaceId,
        created_time: now,
        last_edited_time: now,
        version: 1,
      },
    },
    { pointer: { table: 'discussion', id: discussionId, spaceId }, path: ['comments'], command: 'listAfter', args: { id } },
    { pointer, path: ['text'], command: 'set', args: inline(text) },
    { pointer, path: [], command: 'update', args: { created_by_id: userId, created_by_table: 'notion_user' } },
  ]
}

// A new thread on a block (the page itself for a page comment) with its first comment.
// Inline comments on a text span also need an addAnnotation op on the block's CRDT text, which is not built here
export function newThreadOps(blockId: string, text: string, spaceId: string, userId: string): { discussionId: string; ops: Op[] } {
  const discussionId = randomUUID()
  return {
    discussionId,
    ops: [
      {
        pointer: { table: 'discussion', id: discussionId, spaceId },
        path: [],
        command: 'update',
        args: { type: 'default', parent_id: blockId, parent_table: 'block', resolved: false, space_id: spaceId },
      },
      ...commentOps(discussionId, text, spaceId, userId),
      { pointer: { table: 'block', id: blockId, spaceId }, path: ['discussions'], command: 'listAfter', args: { id: discussionId } },
    ],
  }
}

// Character ids of `quote` in a block's CRDT text (crdt_data.title). Text items carry the id of their first
// character ([replica, counter]) and a length; the n-th character of an item is [replica, counter + n].
// Deleted characters stay as items with a negative length and no text (2026-10-09); they are skipped.
// Anything else unexpected is refused rather than guessed
function crdtSpan(crdtData: any, quote: string) {
  const root = crdtData?.title
  const s = root?.n?.[root?.r]?.s
  if (!s?.x || !Array.isArray(s.i)) throw new Error('このブロックには新しい形式の文字データ（crdt_data）がありません。')
  const known = new Set(['t', 'i', 'o', 'l', 'c', 'a', 'b'])
  const runs: Array<{ id: [string, number]; text: string }> = []
  for (const item of s.i) {
    if (item.t === 's' || item.t === 'e') continue
    const deleted = item.t === 't' && item.l < 0 && item.c === undefined
    if (deleted && Object.keys(item).every(k => known.has(k))) continue
    if (item.t !== 't' || Object.keys(item).some(k => !known.has(k)) || item.c?.length !== item.l) {
      throw new Error('このブロックの文字データに未対応の形が含まれているため、文字を選んでのコメントはできません。')
    }
    runs.push({ id: item.i, text: item.c })
  }
  const full = runs.map(r => r.text).join('')
  const at = full.indexOf(quote)
  if (at < 0) throw new Error(`ブロックの中に「${quote}」が見つかりません。書式を除いた文字のとおりに指定してください。`)
  if (full.indexOf(quote, at + 1) >= 0) throw new Error(`「${quote}」がブロックの中に複数あります。前後の文字を含めて、1か所に決まるように指定してください。`)
  const idAt = (offset: number): [string, number] => {
    let pos = 0
    for (const r of runs) {
      if (offset < pos + r.text.length) return [r.id[0], r.id[1] + offset - pos]
      pos += r.text.length
    }
    throw new Error('文字の位置を計算できませんでした。')
  }
  return { textInstanceId: s.x as string, start: idAt(at), end: idAt(at + quote.length - 1) }
}

// A new thread on a span of a block's text: the comment mark goes on the CRDT text with addAnnotation
export function inlineThreadOps(
  block: { id: string; crdt_data?: unknown },
  quote: string,
  text: string,
  spaceId: string,
  userId: string,
): { discussionId: string; ops: Op[] } {
  const span = crdtSpan(block.crdt_data, quote)
  const { discussionId, ops } = newThreadOps(block.id, text, spaceId, userId)
  const annotate: Op = {
    command: 'addAnnotation',
    pointer: { table: 'block', id: block.id, spaceId },
    path: [],
    opVersion: 2,
    args: {
      type: 'addAnnotation',
      textInstanceId: span.textInstanceId,
      searchLabel: '',
      // [replica, clock]: a fresh replica id per edit, so the clock can start at 1
      id: [randomBytes(9).toString('base64url'), 1],
      start: { id: span.start, anchor: 'before' },
      end: { id: span.end, anchor: 'after' },
      annotation: ['m', discussionId],
    },
  }
  const thread = ops[0] as Op & { args: Record<string, unknown> }
  thread.args.context = [[quote, [['m', discussionId]]]]
  return { discussionId, ops: [annotate, ...ops] }
}

export const resolveOps = (discussionId: string, resolved: boolean, spaceId: string): Op[] => [
  { pointer: { table: 'discussion', id: discussionId, spaceId }, path: [], command: 'update', args: { resolved } },
]

// Deleting a comment (web app's request, 2026-11-27): the text is emptied and deleted_at set. The record stays,
// alive is untouched, and the thread is left as is. The text can't be restored afterwards
export function deleteCommentOps(commentId: string, spaceId: string): Op[] {
  const now = Date.now()
  const pointer = { table: 'comment', id: commentId, spaceId }
  return [
    { pointer, path: ['text'], command: 'set', args: [] },
    { pointer, path: ['content'], command: 'set', args: [] },
    { pointer, path: [], command: 'update', args: { deleted_at: now } },
    { pointer, path: ['last_edited_time'], command: 'set', args: now },
  ]
}

// Threads on a block inside the page refuse the shape above (400 "Tombstone comment must belong to a page-level
// non-property discussion", 2026-12-31). There the comment is marked dead and taken off the thread's list
export const removeCommentOps = (commentId: string, discussionId: string, spaceId: string): Op[] => [
  { pointer: { table: 'comment', id: commentId, spaceId }, path: [], command: 'update', args: { alive: false } },
  { pointer: { table: 'discussion', id: discussionId, spaceId }, path: ['comments'], command: 'listRemove', args: { id: commentId } },
]
