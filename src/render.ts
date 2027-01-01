// Notion recordMap → Markdown
import type { Block, Collection, Decoration, ExtendedRecordMap } from 'notion-types'
import { getBlockValue } from 'notion-utils'

type AnyMap = Record<string, unknown> | undefined

const value = <T>(map: AnyMap, id: string): T | undefined =>
  getBlockValue((map as any)?.[id]) as T | undefined

export const block = (rm: ExtendedRecordMap, id: string) => value<Block>(rm.block, id)

// Blocks that hold a file (uploaded to Notion or an external URL)
export const FILE_TYPES = new Set(['image', 'video', 'file', 'pdf', 'audio'])

export const isCollectionView = (b?: Block) => b?.type === 'collection_view' || b?.type === 'collection_view_page'

export const collectionOf = (rm: ExtendedRecordMap, b: Block) => {
  // リンクドビュー（別の DB を表示する埋め込み）は、ブロックに collection_id が無く、ビューの format.collection_pointer に入っている
  const viewPointer = ((b as any).view_ids ?? [])
    .map((v: string) => value<any>(rm.collection_view, v)?.format?.collection_pointer?.id)
    .find(Boolean)
  const id = (b as any).collection_id ?? (b as any).format?.collection_pointer?.id ?? viewPointer
  return { id, collection: id ? value<Collection>(rm.collection, id) : undefined }
}

const pageTitle = (rm: ExtendedRecordMap, id: string): string => {
  const b = block(rm, id)
  if (!b) return id
  if (isCollectionView(b)) return richText(rm, collectionOf(rm, b).collection?.name as any) || 'Untitled database'
  return richText(rm, (b as any).properties?.title, true) || 'Untitled'
}

const userName = (rm: ExtendedRecordMap, id: string): string => {
  const u = value<any>(rm.notion_user, id)
  return u ? [u.given_name, u.family_name].filter(Boolean).join(' ') || u.name || id : id
}

// Date mention / date property: start_time / end_time ("10:00") sit next to the dates, time_zone only when a time is set
function dateText(d: any): string {
  if (!d) return ''
  const at = (date?: string, time?: string) => (date ? [date, time].filter(Boolean).join(' ') : '')
  const s = [at(d.start_date, d.start_time), at(d.end_date, d.end_time)].filter(Boolean).join(' → ')
  return s && d.time_zone && (d.start_time || d.end_time) ? `${s}（${d.time_zone}）` : s
}

const jst = (ms?: number) =>
  ms ? new Date(ms).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo', dateStyle: 'short', timeStyle: 'short' }) : ''

const userMention = (rm: ExtendedRecordMap, id: string) => `@[${userName(rm, id)}](user:${id})`

// Rich text with formatting, links and mentions. Mentions come out in the form write.ts reads back:
// @[title](notion:ID), @[name](user:ID), @[2026-12-31](date). plain: people and dates as bare text, for titles and
// for columns that hold nothing else
export function richText(rm: ExtendedRecordMap, text?: Decoration[], plain = false): string {
  if (!text) return ''
  return text
    .map(([str, decos]) => {
      let s = str
      // What replaces the text goes first; Notion doesn't keep the order marks were written in
      const marks = [...((decos ?? []) as any[])].sort((a, b) => Number('pude'.includes(b[0])) - Number('pude'.includes(a[0])))
      for (const d of marks) {
        switch (d[0]) {
          case 'p':
            // "@" tells a page mention apart from an ordinary link. A title's line breaks would split the line
            s = `@[${pageTitle(rm, d[1]).replace(/\s+/g, ' ').trim()}](notion:${d[1]})`
            break
          case 'u':
            s = plain ? `@${userName(rm, d[1])}` : userMention(rm, d[1])
            break
          case 'd':
            s = plain ? dateText(d[1]) : `@[${dateText(d[1])}](date)`
            break
          case 'e':
            s = `$${d[1]}$`
            break
          case 'a':
            s = `[${s}](${d[1]})`
            break
          case 'c':
            s = `\`${s}\``
            break
          case 'b':
            s = `**${s}**`
            break
          case 'i':
            s = `*${s}*`
            break
          case 's':
            s = `~~${s}~~`
            break
        }
      }
      return s
    })
    .join('')
}

// Line breaks inside a cell become <br> so they survive the one-line Markdown table row
const cell = (s: string) => s.replace(/\|/g, '\\|').replace(/\n/g, '<br>')

// Columns whose value lives on the row block itself, not in properties. undefined for any other type
function autoValue(rm: ExtendedRecordMap, row: Block, type: string): string | undefined {
  const r: any = row
  switch (type) {
    case 'created_time':
      return jst(r.created_time)
    case 'last_edited_time':
      return jst(r.last_edited_time)
    case 'created_by':
      return r.created_by_id ? `@${userName(rm, r.created_by_id)}` : ''
    case 'last_edited_by':
      return r.last_edited_by_id ? `@${userName(rm, r.last_edited_by_id)}` : ''
  }
  return undefined
}

// A person column set to default to the page's creator ("default": "created_by") holds no value until someone picks
// a person; the web app shows the creator meanwhile, so do the same
const creatorDefault = (rm: ExtendedRecordMap, row: Block, schema: any): string => {
  const r: any = row
  return schema.type === 'person' && schema.default === 'created_by' && r.created_by_id ? `@${userName(rm, r.created_by_id)}` : ''
}

// A formula column's expression as written in Notion's editor. References to columns are "fpp" marks on a placeholder
// character; the name inside the mark is from when the formula was saved, so prefer the column's current name.
// Formulas in the old format hold a syntax tree instead of text, which is returned as JSON
export function formulaText(rm: ExtendedRecordMap, collection: { id?: string; schema?: any } | undefined, column: any): string {
  if (!column.formula2?.code) return column.formula ? JSON.stringify(column.formula) : ''
  return (column.formula2.code as Decoration[])
    .map(part => {
      const ref = ((part[1] ?? []) as any[]).find(d => d[0] === 'fpp')?.[1]
      if (!ref) return richText(rm, [part])
      const current = ref.collection?.id === collection?.id ? collection?.schema?.[ref.property]?.name : undefined
      return `prop(${JSON.stringify(current ?? ref.name)})`
    })
    .join('')
}

// Formula and rollup results aren't in the records; index.ts asks the server for them (rm.computed: row id →
// column id → result). Those that didn't come back are named as not shown rather than looking empty.
// Buttons have no value at all
const COMPUTED_TYPES = ['formula', 'rollup']
const SKIP_TYPES = ['button']
const unsupportedNote = (names: string[]) =>
  `数式・ロールアップの値を取得できなかった列（数式の式は notion_inspect で見られます）: ${names.join(', ')}`

export const isComputed = (schema: { type: string } | undefined) => !!schema && COMPUTED_TYPES.includes(schema.type)

// A computed result as text. undefined when it didn't come back or has a shape not known here
export function computedText(rm: ExtendedRecordMap, result: any): string | undefined {
  const v = result?.value
  switch (result?.type) {
    case 'undefined':
      return ''
    case 'number':
      // 0.1 + 0.2 style leftovers are cut, as the web app does
      return v === undefined || v === null ? '' : typeof v === 'number' ? String(Number(v.toPrecision(12))) : undefined
    case 'checkbox':
      return v ? '✅' : '☐'
    case 'text':
      return v === undefined || typeof v === 'string' ? (v ?? '') : Array.isArray(v) ? richText(rm, v, true) : undefined
    case 'date':
      return v === undefined || v === null ? '' : v.start_date ? dateText(v) : undefined
    case 'person':
      return v?.id ? `@${userName(rm, v.id)}` : undefined
    case 'block':
      return v?.id ? `[${pageTitle(rm, v.id)}](notion:${v.id})` : undefined
    case 'array': {
      const items = (result.values ?? []).map((x: unknown) => computedText(rm, x))
      return items.includes(undefined) ? undefined : items.filter(Boolean).join(', ')
    }
  }
  return undefined
}

const computedOf = (rm: ExtendedRecordMap, rowId: string, propId: string) =>
  computedText(rm, (rm as any).computed?.[rowId]?.[propId])

// DB row properties as "name: value" pairs (skips the title), and the names of columns whose result is missing
export function rowProperties(rm: ExtendedRecordMap, row: Block, collection: Collection) {
  const out: Array<[string, string]> = []
  const unsupported: string[] = []
  for (const [propId, schema] of Object.entries(collection.schema ?? {})) {
    if (propId === 'title' || SKIP_TYPES.includes(schema.type)) continue
    if (isComputed(schema)) {
      const v = computedOf(rm, row.id, propId)
      if (v === undefined) unsupported.push(schema.name)
      else if (v) out.push([schema.name, v])
      continue
    }
    const auto = autoValue(rm, row, schema.type)
    if (auto !== undefined) {
      if (auto) out.push([schema.name, auto])
      continue
    }
    const raw = (row as any).properties?.[propId] as Decoration[] | undefined
    if (!raw) {
      const d = creatorDefault(rm, row, schema)
      if (d) out.push([schema.name, d])
      continue
    }
    let v = richText(rm, raw, schema.type !== 'text')
    if (schema.type === 'checkbox') v = v === 'Yes' ? '✅' : '☐'
    if (v) out.push([schema.name, v])
  }
  return { props: out, unsupported }
}

// Columns that tell rows apart at a glance in search results
const SUMMARY_TYPES = ['auto_increment_id', 'status', 'select', 'checkbox']

// One line for a DB row found by search: its ID, status and select values, and the checkboxes that are on.
// undefined if the database's columns are unknown
export function rowSummary(rm: ExtendedRecordMap, row: Block): string | undefined {
  const schema = value<Collection>(rm.collection, (row as any).parent_id)?.schema
  if (!schema) return undefined
  return Object.entries(schema)
    .filter(([, s]) => SUMMARY_TYPES.includes(s.type))
    .sort(([, a], [, b]) => SUMMARY_TYPES.indexOf(a.type) - SUMMARY_TYPES.indexOf(b.type))
    .map(([id, s]) => {
      const v = richText(rm, (row as any).properties?.[id])
      return s.type === 'checkbox' ? (v === 'Yes' ? `${s.name.trim()}: ✅` : '') : v && `${s.name.trim()}: ${v}`
    })
    .filter(Boolean)
    .join(' / ')
}

const MAX_COLUMNS = 10

// Columns in the order the view shows them (falls back to the schema order), and those past MAX_COLUMNS, which are
// left out of the table
function viewColumns(rm: ExtendedRecordMap, collection: Collection, viewId?: string) {
  const schema = collection.schema ?? {}
  const view: any = viewId ? value<any>(rm.collection_view, viewId) : undefined
  const props: any[] | undefined =
    view?.format?.table_properties ?? view?.format?.board_properties ?? view?.format?.timeline_table_properties
  const ids = (props?.length ? props.filter(p => p.visible !== false).map(p => p.property) : Object.keys(schema)).filter(
    id => id !== 'title' && schema[id] && !SKIP_TYPES.includes(schema[id].type),
  )
  return {
    cols: ids.slice(0, MAX_COLUMNS).map(id => [id, schema[id]] as const),
    overflow: ids.slice(MAX_COLUMNS).map(id => schema[id].name),
  }
}

function shownColumns(rm: ExtendedRecordMap, collection: Collection, viewId?: string, columnIds?: string[]) {
  if (!columnIds) return viewColumns(rm, collection, viewId)
  const schema = collection.schema ?? {}
  const asked = columnIds.filter(id => id !== 'title' && !SKIP_TYPES.includes(schema[id].type))
  return { cols: asked.map(id => [id, schema[id]] as const), overflow: [] as string[] }
}

// Formula / rollup columns a table will show, i.e. the ones whose results have to be asked for
export const computedColumns = (rm: ExtendedRecordMap, collection: Collection, viewId?: string, columnIds?: string[]) =>
  shownColumns(rm, collection, viewId, columnIds).cols.filter(([, s]) => isComputed(s)).map(([id]) => id)

// Takes out the computed columns no row has a result for
function dropMissing(rm: ExtendedRecordMap, rows: Block[], cols: Column[]) {
  const missing = cols.filter(([id, s]) => isComputed(s) && rows.length && rows.every(r => computedOf(rm, r.id, id) === undefined))
  return { cols: cols.filter(c => !missing.includes(c)), unsupported: missing.map(([, s]) => s.name) }
}

const MAX_RELATIONS = 5

function propertyText(rm: ExtendedRecordMap, raw: Decoration[] | undefined, type: string) {
  if (type !== 'relation' || !raw) return richText(rm, raw, type !== 'text')
  const ids = raw.flatMap(([, decos]) => ((decos ?? []) as any[]).filter(d => d[0] === 'p').map(d => d[1] as string))
  const shown = ids.slice(0, MAX_RELATIONS).map(id => `[${pageTitle(rm, id)}](notion:${id})`)
  return shown.join(', ') + (ids.length > MAX_RELATIONS ? ` …ほか${ids.length - MAX_RELATIONS}件` : '')
}

const OPTION_TYPES = ['select', 'multi_select', 'status']

// Choices of select / multi_select / status properties, so values that no row uses yet are visible too
function renderOptions(collection: Collection): string {
  const lines = Object.values(collection.schema ?? {})
    .filter(s => OPTION_TYPES.includes(s.type) && (s as any).options?.length)
    .map(s => {
      const options: any[] = (s as any).options
      const label = (id: string) => options.find(o => o.id === id)?.value
      const groups: any[] = (s as any).groups ?? []
      const body = groups.length
        ? groups
            .map(g => `[${g.name}] ${(g.optionIds ?? []).map(label).filter(Boolean).join(' / ')}`)
            .join(' ｜ ')
        : options.map(o => o.value).join(' / ')
      return `- **${s.name}**（${s.type}）: ${body}`
    })
  return lines.length ? `**選択肢**\n\n${lines.join('\n')}\n\n` : ''
}

type Column = readonly [string, Collection['schema'][string]]

// Rows as a table: title, the given columns, id
function rowTable(rm: ExtendedRecordMap, rows: Block[], cols: Column[]): string {
  let md = `| タイトル | ${[...cols.map(([, s]) => cell(s.name)), 'id'].join(' | ')} |\n`
  md += `|${' --- |'.repeat(cols.length + 2)}\n`
  for (const r of rows) {
    const vals = cols.map(([id, s]) => {
      const raw = (r as any).properties?.[id]
      if (s.type === 'checkbox') return raw?.[0]?.[0] === 'Yes' ? '✅' : '☐'
      if (isComputed(s)) return cell(computedOf(rm, r.id, id) ?? '（取得できず）')
      return cell(autoValue(rm, r, s.type) ?? (raw ? propertyText(rm, raw, s.type) : creatorDefault(rm, r, s)))
    })
    md += `| ${[cell(richText(rm, (r as any).properties?.title, true)), ...vals, r.id].join(' | ')} |\n`
  }
  return md
}

// Result of notion_query_db. Columns: the ones asked for, or those the view shows. ids holds one row more than
// limit when there are more
export function renderQuery(
  rm: ExtendedRecordMap,
  collection: Collection,
  ids: string[],
  opts: { limit: number; offset: number; viewId?: string; columnIds?: string[] },
): string {
  const { limit, offset, viewId, columnIds } = opts
  const { cols: wanted, overflow } = shownColumns(rm, collection, viewId, columnIds)
  const rows = ids.slice(0, limit).map(id => block(rm, id)).filter(Boolean) as Block[]
  const { cols, unsupported } = dropMissing(rm, rows, wanted)
  const range = offset ? `${offset + 1}件目から${rows.length}件` : `${rows.length}件`
  let md = `**🗂 ${richText(rm, collection.name as any) || 'Untitled database'}**（${range}）\n\n`
  md += rows.length ? rowTable(rm, rows, cols) : '_(該当する行はありません)_\n'
  const notes: string[] = []
  if (ids.length > limit) notes.push(`…続きがあります（offset: ${offset + limit} で続きを読めます）`)
  if (overflow.length) notes.push(`表に出していない列（${MAX_COLUMNS}列を超えた分。columns で指定すると出ます）: ${overflow.join(', ')}`)
  if (unsupported.length) notes.push(unsupportedNote(unsupported))
  return md + notes.map(n => `\n_${n}_\n`).join('')
}

function renderCollection(rm: ExtendedRecordMap, b: Block, rowLimit: number, preferredViewId?: string): string {
  const { id: collectionId, collection } = collectionOf(rm, b)
  if (!collection) return `> (データベース: 読み込めませんでした)\n`
  const name = richText(rm, collection.name as any) || 'Untitled database'
  const views: string[] = (b as any).view_ids ?? []
  const viewId = preferredViewId && views.includes(preferredViewId) ? preferredViewId : views[0]
  const query = (rm.collection_query as any)?.[collectionId]?.[viewId] ?? {}
  if (query.error) return `**🗂 ${name}**\n\n> (取得エラー: ${query.error})\n`
  const ids: string[] = query.collection_group_results?.blockIds?.length
    ? query.collection_group_results.blockIds
    : Object.values(query).flatMap((q: any) => q?.blockIds ?? [])
  const total: number | undefined = query.collection_group_results?.total
  const hasMore: boolean | undefined = query.collection_group_results?.hasMore
  const rows = [...new Set(ids)].map(id => block(rm, id)).filter(Boolean) as Block[]
  const { cols: wanted, overflow } = viewColumns(rm, collection, viewId)
  const { cols, unsupported } = dropMissing(rm, rows.slice(0, rowLimit), wanted)
  const shown = Math.min(rows.length, rowLimit)
  let md = `**🗂 ${name}**（${shown}件表示${total !== undefined ? ` / 全${total}件` : ''}）\n\n`
  if (!rows.length) return md + '_(行なし、または取得できませんでした)_\n'
  md += rowTable(rm, rows.slice(0, rowLimit), cols)
  // The total rarely comes back, so loadPage asks for one row more than rowLimit: getting it means there is more
  const notes: string[] = []
  if (total !== undefined && total > shown) {
    notes.push(`…ほか ${total - shown} 件（row_limit を増やすと表示されます）`)
  } else if (total === undefined && (rows.length > rowLimit || hasMore)) {
    notes.push(`…続きがあります（${rowLimit}件で切っています。row_limit を増やすか、notion_query_db で絞り込んでください）`)
  }
  if (overflow.length) notes.push(`表に出していない列（${MAX_COLUMNS}列を超えた分）: ${overflow.join(', ')}`)
  if (unsupported.length) notes.push(unsupportedNote(unsupported))
  return md + notes.map(n => `\n_${n}_\n`).join('')
}

// Blocks rendered as one list-style line; a blank line is needed before whatever follows them
const LINE_TYPES = new Set(['bulleted_list', 'numbered_list', 'to_do', 'toggle', 'page', 'alias', 'bookmark'])

export function renderBlocks(rm: ExtendedRecordMap, ids: string[] | undefined, depth: number, rowLimit: number): string {
  let md = ''
  let num = 0
  let prevType = ''
  for (const id of ids ?? []) {
    const b = block(rm, id)
    if (!b || (b as any).alive === false) continue
    num = b.type === 'numbered_list' ? num + 1 : 0
    if (LINE_TYPES.has(prevType) && !LINE_TYPES.has(b.type)) md += '\n'
    md += renderBlock(rm, b, depth, rowLimit, num)
    prevType = b.type
  }
  return md
}

function renderBlock(rm: ExtendedRecordMap, b: Block, depth: number, rowLimit: number, num: number): string {
  const indent = '  '.repeat(depth)
  const t = richText(rm, (b as any).properties?.title)
  const kids = () => renderBlocks(rm, (b as any).content, depth + 1, rowLimit)
  const flat = () => renderBlocks(rm, (b as any).content, depth, rowLimit)
  switch (b.type) {
    case 'text':
      return (t ? `${indent}${t}\n\n` : '\n') + kids()
    case 'header':
    case 'sub_header':
    case 'sub_sub_header':
    case 'header_4': {
      // A toggle heading keeps its blocks in content; "▶" marks it, as for a plain toggle
      const level = { header: 1, sub_header: 2, sub_sub_header: 3, header_4: 4 }[b.type]
      const toggle = (b as any).format?.toggleable ? '▶ ' : ''
      // Its blocks may end with a list line; a blank line keeps the next block from joining the list
      const body = flat()
      return `${'#'.repeat(level)} ${toggle}${t}\n\n` + body + (body && !body.endsWith('\n\n') ? '\n' : '')
    }
    case 'bulleted_list':
      return `${indent}- ${t}\n` + kids()
    case 'numbered_list':
      return `${indent}${num}. ${t}\n` + kids()
    case 'to_do': {
      const checked = richText(rm, (b as any).properties?.checked) === 'Yes'
      return `${indent}- [${checked ? 'x' : ' '}] ${t}\n` + kids()
    }
    case 'toggle':
      return `${indent}- ▶ ${t}\n` + kids()
    case 'quote':
      return `> ${t}\n\n` + flat()
    case 'callout': {
      const icon = (b as any).format?.page_icon ?? '💡'
      const body = [t, flat()].filter(Boolean).join('\n').trim()
      return body.split('\n').map((l, i) => `> ${i === 0 ? icon + ' ' : ''}${l}`).join('\n') + '\n\n'
    }
    case 'code': {
      const lang = richText(rm, (b as any).properties?.language).toLowerCase()
      return '```' + lang + '\n' + t + '\n```\n\n'
    }
    case 'equation':
      return `$$\n${t}\n$$\n\n`
    case 'divider':
      return '---\n\n'
    case 'page':
      return `${indent}- 📄 [${t || 'Untitled'}](notion:${b.id})\n`
    case 'alias': {
      const target = (b as any).format?.alias_pointer?.id
      return target ? `${indent}- 🔗 [${pageTitle(rm, target)}](notion:${target})\n` : ''
    }
    case 'bookmark': {
      const link = richText(rm, (b as any).properties?.link)
      return `${indent}- 🔖 [${t || link}](${link})\n`
    }
    case 'image':
    case 'video':
    case 'file':
    case 'pdf':
    case 'audio': {
      const caption = richText(rm, (b as any).properties?.caption)
      // Uploaded files open only through the signed URL loadPage asks for (it expires); external ones as they are
      const source: string | undefined = (b as any).properties?.source?.[0]?.[0]
      const url = (rm as any).signed_urls?.[b.id] ?? source
      if (!url) return `${indent}[${b.type}${caption ? `: ${caption}` : ''}]\n\n`
      if (b.type === 'image') return `${indent}![${caption}](${url})\n\n`
      const name = caption || t || decodeURIComponent(url.split('?')[0].split('/').pop() ?? '')
      return `${indent}[${b.type}: ${name}](${url})\n\n`
    }
    case 'embed':
    case 'figma':
    case 'tweet':
    case 'gist':
    case 'maps':
    case 'drive': {
      const src = (b as any).format?.display_source ?? richText(rm, (b as any).properties?.source)
      return `${indent}[${b.type}](${src})\n\n`
    }
    case 'table': {
      const order: string[] = (b as any).format?.table_block_column_order ?? []
      const header = (b as any).format?.table_block_column_header
      const rows = ((b as any).content ?? []).map((id: string) => block(rm, id)).filter(Boolean)
      if (!rows.length || !order.length) return ''
      const line = (r: any) => `| ${order.map(c => cell(richText(rm, r.properties?.[c]))).join(' | ')} |\n`
      let md = line(rows[0])
      md += `|${' --- |'.repeat(order.length)}\n`
      if (!header) md = `|${'  |'.repeat(order.length)}\n|${' --- |'.repeat(order.length)}\n` + line(rows[0])
      return md + rows.slice(1).map(line).join('') + '\n'
    }
    case 'column_list':
    case 'column':
    case 'transclusion_container':
      return flat()
    case 'transclusion_reference': {
      const ref = (b as any).format?.transclusion_reference_pointer?.id
      const rb = ref && block(rm, ref)
      return rb ? renderBlocks(rm, (rb as any).content, depth, rowLimit) : ''
    }
    case 'collection_view':
    case 'collection_view_page':
      return renderCollection(rm, b, rowLimit) + '\n'
    case 'table_of_contents':
    case 'breadcrumb':
      return ''
    // Previews of links to other services (Figma, GitHub, ...)
    case 'external_object_instance': {
      const { original_url: url, domain } = (b as any).format ?? {}
      return url ? `${indent}[${t || `埋め込み: ${domain ?? 'リンク'}`}](${url})\n\n` : `${indent}[未対応のブロック: ${b.type}]\n\n`
    }
    default: {
      if (t) return `${indent}${t}\n\n` + flat()
      // Say that something is here instead of dropping it silently
      const src = (b as any).format?.display_source ?? richText(rm, (b as any).properties?.source)
      if (src) return `${indent}[${b.type}](${src})\n\n` + flat()
      return flat() || `${indent}[未対応のブロック: ${b.type}]\n\n`
    }
  }
}

// Title, and the row's properties if the page is a DB row
export function renderHead(rm: ExtendedRecordMap, pageId: string): string {
  const page = block(rm, pageId)
  let md = `# ${pageTitle(rm, pageId)}\n\n`
  if (page && (page as any).parent_table === 'collection') {
    const collection = value<Collection>(rm.collection, (page as any).parent_id)
    if (collection) {
      const { props, unsupported } = rowProperties(rm, page, collection)
      const lines = props.map(([k, v]) => `- **${k}**: ${v}`)
      if (unsupported.length) lines.push(`- _${unsupportedNote(unsupported)}_`)
      if (lines.length) md += lines.join('\n') + '\n\n'
    }
  }
  return md
}

// Whole page: title, row properties (if a DB row), then body
export function renderPage(rm: ExtendedRecordMap, pageId: string, rowLimit: number, viewId?: string): string {
  const page = block(rm, pageId)
  if (!page) throw new Error('ページが見つかりません（権限がないか、IDが違う可能性があります）')
  if (isCollectionView(page)) {
    const { collection } = collectionOf(rm, page)
    return (
      `# ${pageTitle(rm, pageId)}\n\n` +
      (collection ? renderOptions(collection) : '') +
      renderCollection(rm, page, rowLimit, viewId)
    )
  }
  const head = renderHead(rm, pageId)
  // A rule between the properties and the body; a page without properties has only the title line
  return head + (head.includes('\n- ') ? '---\n\n' : '') + renderBlocks(rm, (page as any).content, 0, rowLimit) + renderComments(rm, pageId)
}

// Comment threads (discussion → comment records). A thread sits on the page itself or on a block;
// on a block, the commented span carries an ["m", discussionId] mark in the block's text
function renderComments(rm: ExtendedRecordMap, pageId: string): string {
  // The record map also carries threads of linked pages, so keep only those on this page's blocks
  const onPage = pageBlockIds(rm, pageId)
  const discussions = Object.keys((rm as any).discussion ?? {})
    .map(id => value<any>((rm as any).discussion, id))
    .filter(d => d && d.alive !== false && onPage.has(d.parent_id))
  const threads = discussions
    .map(d => {
      const comments = (d.comments ?? [])
        .map((cid: string) => value<any>((rm as any).comment, cid))
        // A deleted comment keeps its record with empty text and deleted_at (2026-11-27)
        .filter((c: any) => c && c.alive !== false && !c.deleted_at)
      return { d, comments }
    })
    .filter(t => t.comments.length)
    .sort((a, b) => (a.comments[0].created_time ?? 0) - (b.comments[0].created_time ?? 0))
  if (!threads.length) return ''
  let md = '\n---\n\n## コメント\n\n'
  for (const { d, comments } of threads) {
    md += `- ${commentTarget(rm, d, pageId)}${d.resolved ? '（解決済み）' : ''}（スレッド: ${d.id.replace(/-/g, '')}）\n`
    for (const c of comments) {
      // Keep the comment's line breaks; continuation lines are indented under the list item
      const [first, ...rest] = richText(rm, c.text ?? c.properties?.title).trimEnd().split('\n')
      md += `  - ${userMention(rm, c.created_by_id)}（${jst(c.created_time)}、コメント: ${c.id.replace(/-/g, '')}）: ${first}\n`
      for (const line of rest) md += `    ${line}\n`
    }
  }
  return md
}

// The page and every block under it, without going into child pages or databases
export function pageBlockIds(rm: ExtendedRecordMap, pageId: string): Set<string> {
  const ids = new Set<string>([pageId])
  const walk = (content?: string[]) => {
    for (const id of content ?? []) {
      const b: any = block(rm, id)
      if (!b || ids.has(id)) continue
      ids.add(id)
      if (b.type !== 'page' && !isCollectionView(b)) walk(b.content)
    }
  }
  walk((block(rm, pageId) as any)?.content)
  return ids
}

function commentTarget(rm: ExtendedRecordMap, d: any, pageId: string): string {
  if (d.parent_id === pageId) return 'ページへのコメント'
  const b: any = block(rm, d.parent_id)
  const title: Decoration[] = b?.properties?.title ?? []
  const marked = title
    .filter(([, decos]) => (decos as any[] | undefined)?.some(x => x[0] === 'm' && x[1] === d.id))
    .map(([s]) => s)
    .join('')
  const quote = marked || richText(rm, d.context, true) || richText(rm, title, true)
  const short = quote.replace(/\s+/g, ' ').slice(0, 80)
  return quote ? `「${short}${quote.length > 80 ? '…' : ''}」へのコメント` : 'ブロックへのコメント'
}

// Block tree with ids, for picking which blocks to replace or delete. Child pages and databases are not expanded
export function blockOutline(rm: ExtendedRecordMap, ids: string[] | undefined, depth = 0): string {
  let out = ''
  for (const id of ids ?? []) {
    const b = block(rm, id)
    if (!b || (b as any).alive === false) continue
    const t = isCollectionView(b) ? pageTitle(rm, b.id) : richText(rm, (b as any).properties?.title, true)
    const snippet = t.replace(/\s+/g, ' ').slice(0, 60)
    const indent = '  '.repeat(depth)
    const head = `${indent}- ${b.id.replace(/-/g, '')} ${b.type}`
    if (b.type === 'table') {
      out += `${head}: ${tableColumns(rm, b)}\n`
      // Rows with every cell in full (line breaks as \n) and last_edited_time, for notion_update_table_cell
      const order: string[] = (b as any).format?.table_block_column_order ?? []
      for (const rid of (b as any).content ?? []) {
        const r: any = block(rm, rid)
        if (!r || r.alive === false) continue
        const cells = order.map(c => richText(rm, r.properties?.[c]).replace(/\|/g, '\\|').replace(/\n/g, '\\n'))
        out += `${indent}  - ${rid.replace(/-/g, '')} table_row（last_edited_time: ${r.last_edited_time}）: | ${cells.join(' | ')} |\n`
      }
      continue
    }
    out += `${head}${snippet ? `: ${snippet}${t.length > 60 ? '…' : ''}` : ''}\n`
    if (b.type !== 'page' && !isCollectionView(b)) out += blockOutline(rm, (b as any).content, depth + 1)
  }
  return out
}

// "列: 1=<id>「見出し」, 2=..." – column ids in order, with the header row's text when the table has one
export function tableColumns(rm: ExtendedRecordMap, table: Block): string {
  const order: string[] = (table as any).format?.table_block_column_order ?? []
  const first: any = block(rm, (table as any).content?.[0])
  const hasHeader = (table as any).format?.table_block_column_header
  const cols = order.map((c, i) => {
    const name = hasHeader && first ? richText(rm, first.properties?.[c], true).replace(/\s+/g, ' ') : ''
    return `${i + 1}=${c}${name ? `「${name}」` : ''}`
  })
  return `列: ${cols.join(', ')}${hasHeader ? '（1行目が見出し）' : ''}`
}
