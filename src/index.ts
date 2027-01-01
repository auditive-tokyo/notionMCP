#!/usr/bin/env node
// Notion MCP server using the browser session (token_v2). Read-only unless NOTION_ALLOW_WRITE=1.
// Talks to Notion's internal API directly; the token never leaves this machine except to Notion.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { NotionAPI } from 'notion-client'
import { getBlockValue, parsePageId } from 'notion-utils'
import { z } from 'zod'
import { block, blockOutline, collectionOf, computedColumns, FILE_TYPES, formulaText, isCollectionView, isComputed, pageBlockIds, renderHead, renderPage, renderQuery, richText, rowSummary } from './render.js'
import { downloadFile } from './files.js'
import { buildFilters, buildSorts, needsUsers, OPS } from './query.js'
import {
  API_BASE_URL,
  browserHeaders,
  addTableRowOps,
  appendOps,
  canonical,
  assertWritable,
  cellValue,
  blockOps,
  commentOps,
  createPageOps,
  createRowOps,
  defaultTimeZone,
  deleteCommentOps,
  deleteOps,
  findColumn,
  inlineThreadOps,
  markdownToBlocks,
  movePageOps,
  propertyMap,
  newThreadOps,
  REBUILDABLE_TYPES,
  removeCommentOps,
  restorePage,
  renamePageOps,
  replaceText,
  resolveOps,
  lostMarks,
  segmentsOf,
  submit,
  updateRowOps,
  type PropInput,
} from './write.js'

const MAX_CHARS = 100_000

const notion = new NotionAPI({
  apiBaseUrl: API_BASE_URL,
  authToken: process.env.NOTION_TOKEN_V2 || undefined,
  activeUser: process.env.NOTION_ACTIVE_USER || undefined,
  // Decides where a day starts in date filters. The library's own default is America/New_York
  userTimeZone: defaultTimeZone(),
  // Same headers as the web app
  ofetchOptions: { headers: browserHeaders },
})

const text = (s: string) => ({
  content: [{ type: 'text' as const, text: s.length > MAX_CHARS ? s.slice(0, MAX_CHARS) + '\n\n…(truncated)' : s }],
})

// Cloudflare in front of Notion can answer with its own HTML page instead of Notion's JSON.
// Say so, rather than letting a 403 look like an expired token
const cloudflareError = (e: unknown) => {
  const res = (e as any)?.response
  const data = (e as any)?.data
  const html = typeof data === 'string' ? data : ''
  const header = (k: string) => res?.headers?.get?.(k) ?? undefined
  // Not the `server` header: Notion's own answers have it too
  if (!/cloudflare/i.test(html) && !header('cf-mitigated')) return undefined
  const lines = [
    `HTTP ${res?.status ?? (e as any)?.status ?? '?'}`,
    `エラーコード: ${html.match(/(?:error code|cf-error-code)[^0-9]{0,80}?(\d{4})/i)?.[1] ?? '（なし）'}`,
    `Ray ID: ${header('cf-ray') ?? '（なし）'}`,
    `retry-after: ${header('retry-after') ?? '（なし）'}`,
  ]
  return (
    '\nNotion ではなく Cloudflare がエラーを返しました（リクエストは Notion に届いていません）。トークンの期限切れではありません。少し待ってから試してください。\n' +
    lines.map(l => `- ${l}`).join('\n')
  )
}

const fail = (e: unknown) => {
  const cf = cloudflareError(e)
  if (cf) return { ...text(`Error: ${(e as Error)?.message ?? String(e)}${cf}`), isError: true }
  const status = (e as any)?.response?.status ?? (e as any)?.status
  const hint =
    status === 401 || status === 403
      ? '\n認証エラーです。NOTION_TOKEN_V2 が期限切れか、NOTION_ACTIVE_USER が違う可能性があります。ブラウザから取り直してください。'
      : ''
  // Notion explains rejected requests in the response body ({ name, message, debugMessage })
  const data = (e as any)?.data
  const detail = data ? `\n${typeof data === 'string' ? data.slice(0, 2000) : JSON.stringify(data).slice(0, 2000)}` : ''
  return { ...text(`Error: ${(e as Error)?.message ?? String(e)}${detail}${hint}`), isError: true }
}

const viewIdOf = (urlOrId: string) => {
  const v = urlOrId.match(/[?&]v=([0-9a-f]{32})/i)?.[1]
  return v ? parsePageId(v, { uuid: true }) : undefined
}

const toId = (urlOrId: string) => {
  const id = parsePageId(urlOrId, { uuid: true })
  if (!id) throw new Error(`ページIDを解釈できません: ${urlOrId}`)
  return id
}

const pageUrl = (id: string) => `https://app.notion.com/p/${id.replace(/-/g, '')}`

// Workspaces seen in fetched pages. Guests don't get them from getSpaces, so search uses these too
const knownSpaceIds = new Set<string>(
  (process.env.NOTION_SPACE_IDS ?? '').split(',').map(s => s.trim()).filter(Boolean),
)

const server = new McpServer({ name: 'notion-local', version: '0.2.0' })

server.registerTool(
  'notion_get_page',
  {
    title: 'Get Notion page',
    description:
      'Notionのページ（またはデータベース）をURLかIDで取得し、Markdownで返す。本文中の子ページは notion:<id> 形式のリンクになるので、続けて読む場合はそのIDで再度呼ぶ。',
    inputSchema: {
      url_or_id: z.string().describe('NotionページのURL、または32桁のページID'),
      row_limit: z.number().int().min(1).max(500).default(50).describe('埋め込みデータベースの表示行数の上限'),
      properties_only: z.boolean().default(false).describe('true でタイトルとプロパティだけを返す（本文・コメントは読まない）。ステータスなどを確かめるだけのときに使う。データベース自体には使えない'),
      block_ids: z.boolean().default(false).describe('true で本文のブロック一覧（ID・型・先頭の文字）を末尾に付ける。ブロックの置き換え・削除・途中への挿入の前に使う'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ url_or_id, row_limit, properties_only, block_ids }) => {
    try {
      const id = toId(url_or_id)
      if (properties_only) return text(renderHead(await loadHead(id), id))
      const viewId = viewIdOf(url_or_id)
      const rm = await loadPage(id, row_limit, viewId)
      const outline = block_ids ? blockOutline(rm, (block(rm, id) as any)?.content) : ''
      return text(renderPage(rm, id, row_limit, viewId) + (outline ? `\n---\n\nブロック一覧（ID 型: 先頭の文字）:\n\n${outline}` : ''))
    } catch (e) {
      return fail(e)
    }
  },
)

server.registerTool(
  'notion_search',
  {
    title: 'Search Notion',
    description: 'アクセス可能なワークスペース内のページをキーワード検索する。データベースの行には、ID・ステータス・select の値と、チェックの入った checkbox の列も付ける（値が空の列は出さない）。ゲスト参加のワークスペースは一覧に出ないため、先にそのワークスペースのページを notion_get_page で一度読むか、space_id を指定する。データベースによっては行が結果に出ないことがあるので、「該当なし」でも存在しないとは限らない。データベースの行を確実に探すなら notion_query_db を使う。',
    inputSchema: {
      query: z.string().min(1),
      limit: z.number().int().min(1).max(50).default(20),
      space_id: z.string().optional().describe('検索対象のワークスペースID。省略時は参加中の全ワークスペースを検索'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ query, limit, space_id }) => {
    try {
      const spaceIds = space_id ? [space_id] : await listSpaceIds()
      if (!spaceIds.length) throw new Error('ワークスペースが見つかりません。space_id を指定してください。')
      const lines: string[] = []
      for (const ancestorId of spaceIds) {
        const res = await notion.search({
          ancestorId,
          query,
          limit,
          filters: { isDeletedOnly: false, excludeTemplates: true, isNavigableOnly: false, requireEditPermissions: false },
        })
        const rm: any = res.recordMap
        await fillSearchRows(rm, res.results.map(r => r.id))
        for (const r of res.results) {
          const b = block(rm, r.id)
          const title = b ? richText(rm, (b as any).properties?.title).replace(/\s+/g, ' ').trim() || 'Untitled' : r.id
          const path = r.highlight?.pathText ? ` — ${r.highlight.pathText.replace(/<\/?[^>]+>/g, '')}` : ''
          lines.push(`- ${title} (id: ${r.id.replace(/-/g, '')})${path}`)
          if ((b as any)?.parent_table === 'collection') {
            const summary = rowSummary(rm, b!) ?? '（列の値を取得できませんでした）'
            if (summary) lines.push(`  - ${summary}`)
          }
        }
      }
      return text(lines.length ? lines.join('\n') : '該当なし')
    } catch (e) {
      return fail(e)
    }
  },
)

server.registerTool(
  'notion_query_db',
  {
    title: 'Query Notion database',
    description:
      'データベースの行を、キーワード・条件・並び順・列を指定して一覧する。保存されたビューの絞り込みは使わない（ビューのとおりに読むなら notion_get_page）。続きは offset で読む。',
    inputSchema: {
      database: z.string().describe('データベース（または、それを1つだけ含むページ）の URL か ID。?v= があれば、columns と sorts を省略したときにそのビューの列と並びを使う'),
      query: z.string().min(1).optional().describe('データベースの中をキーワードで検索する。対象はタイトルとプロパティで、本文は含まない（本文から探すなら notion_search）。空白で区切っても1つの文字列として探すので、複数の語で絞るなら filter の contains を並べる'),
      filter: z
        .array(
          z.object({
            property: z.string().describe('列の名前。タイトルの列は「タイトル」でもよい'),
            op: z
              .enum(OPS)
              .describe(
                'テキスト・タイトル・URL: is / is_not / contains / not_contains / starts_with / ends_with。数値・ID: is / is_not / gt / gte / lt / lte。日付・作成日時・更新日時: is / before / after / on_or_before / on_or_after。select / status / checkbox: is / is_not。multi_select・人・リレーション: contains / not_contains。checkbox 以外は is_empty / is_not_empty も使える',
              ),
            value: z
              .union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))])
              .optional()
              .describe('値。配列なら「どれかに当てはまる」（is_not / not_contains では「どれにも当てはまらない」）。日付は YYYY-MM-DD、人はユーザー名かユーザー ID、リレーションはページの URL か ID、checkbox は true / false。is_empty / is_not_empty では不要'),
          }),
        )
        .optional()
        .describe('絞り込みの条件'),
      match: z.enum(['all', 'any']).default('all').describe('filter が複数のとき、すべてに当てはまる行（all）か、どれかに当てはまる行（any）か'),
      sorts: z
        .array(z.object({ property: z.string(), direction: z.enum(['ascending', 'descending']).default('ascending') }))
        .optional()
        .describe('並び順。先に書いたものを優先する'),
      columns: z.array(z.string()).optional().describe('表に出す列の名前（タイトルと id は必ず出る）。空の配列ならタイトルと id だけ'),
      limit: z.number().int().min(1).max(500).default(50),
      offset: z.number().int().min(0).max(5000).default(0).describe('先頭から飛ばす行数'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ database, query, filter = [], match, sorts, columns, limit, offset }) => {
    try {
      const pageId = toId(database)
      const rm: any = await notion.getPage(pageId, { signFileUrls: false, fetchCollections: false })
      for (const key of ['collection', 'collection_view', 'notion_user']) rm[key] ??= {}
      const b: any = databaseBlock(rm, pageId)
      const { id: collectionId } = collectionOf(rm, b)
      if (b.space_id) knownSpaceIds.add(b.space_id)
      const views: string[] = b.view_ids ?? []
      const asked = viewIdOf(database)
      const viewId = asked && views.includes(asked) ? asked : views[0]
      if (!collectionId || !viewId) throw new Error('データベースのビューを読めませんでした。')
      if (!getBlockValue<any>(rm.collection[collectionId])?.schema) Object.assign(rm.collection, await fetchRecords('collection', [collectionId]))
      let { schema, users } = databaseInfo(rm, collectionId)
      // Names of people are only known from rows, so read some first when a condition uses one
      if (needsUsers(schema, filter)) users = databaseInfo(await loadPage(pageId, 100), collectionId).users
      const columnIds = columns?.map(c => findColumn(schema, c)[0])
      const view: any = getBlockValue(rm.collection_view[viewId])
      const collection = getBlockValue(rm.collection[collectionId]) as any
      // getCollectionData builds the request from this object, so it holds our conditions in place of the saved ones
      const res: any = await queryRows(
        rm,
        collectionId,
        viewId,
        {
          type: 'table',
          query2: {
            sort: sorts ? buildSorts(schema, sorts) : (view?.query2?.sort ?? []),
            filter: { operator: 'and', filters: buildFilters(schema, filter, match, users) },
          },
        } as any,
        computedColumns(rm, collection, viewId, columnIds),
        // One row more than shown, to tell whether there are more. The request has no offset, so skipped rows are read too
        { limit: offset + limit + 1, searchQuery: query ?? '', spaceId: b.space_id },
      )
      for (const key of ['block', 'collection', 'collection_view', 'notion_user']) rm[key] = { ...rm[key], ...res.recordMap?.[key] }
      const result: any = res.result?.reducerResults?.collection_group_results
      if (!result) throw new Error(`検索の結果を読めませんでした（結果のキー: ${Object.keys(res.result?.reducerResults ?? {}).join(', ') || 'なし'}）`)
      const ids: string[] = [...new Set<string>(result.blockIds ?? [])].slice(offset)
      // Only the listed rows matter from here on
      rm.block = Object.fromEntries(ids.slice(0, limit).filter(id => rm.block[id]).map(id => [id, rm.block[id]]))
      await fillUsers(rm)
      await fillRelationTitles(rm)
      return text(renderQuery(rm, collection, ids, { limit, offset, viewId, columnIds }))
    } catch (e) {
      return fail(e)
    }
  },
)

// Image types the model can look at directly; anything else (SVG, PDF, ...) is saved for the client to open
const VIEWABLE = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const MAX_INLINE_BYTES = 3.5 * 1024 * 1024

server.registerTool(
  'notion_get_file',
  {
    title: 'Get a file from Notion',
    description:
      'ページに貼られた画像・ファイル・PDF などを取得する。PNG / JPEG / GIF / WebP は画像として返す（見られる）。SVG（draw.io の図など）・PDF・そのほか、または大きい画像は、このマシンの一時フォルダに保存してパスを返すので、そのファイルを読む。Notion にアップロードされたものだけが対象（20MB まで）。',
    inputSchema: {
      file: z.string().describe('notion_get_page が出した画像・ファイルの URL（file.notion.com/…&id=…）か、そのブロックの ID'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ file }) => {
    try {
      // The signed URL names several ids; the block is the one in "id"
      const id = toId(file.match(/[?&]id=([0-9a-f-]{32,36})/i)?.[1] ?? file)
      const rm: any = (await notion.getBlocks([id])).recordMap
      const b: any = block(rm, id)
      if (!b) throw new Error(`ブロックが見つかりません: ${id}`)
      if (!FILE_TYPES.has(b.type)) throw new Error(`画像・ファイルのブロックではありません（種類: ${b.type}）。`)
      const source: string | undefined = b.properties?.source?.[0]?.[0]
      if (!source) throw new Error('ファイルがまだ入っていないブロックです。')
      await notion.addSignedUrls({ recordMap: rm, contentBlockIds: [id] })
      const signedUrl: string | undefined = rm.signed_urls?.[id]
      if (!signedUrl) throw new Error(`Notion にアップロードされたファイルではありません。URL を直接開いてください: ${source}`)
      const name = richText(rm, b.properties?.title) || decodeURIComponent(new URL(signedUrl).pathname.split('/').pop() ?? '') || 'file'
      const { data, mime } = await downloadFile({
        signedUrl,
        source,
        blockId: id,
        spaceId: b.space_id,
        isImage: b.type === 'image',
        isHtml: /\.html?$/i.test(name),
      })
      const about = `${name}（${mime}、${Math.ceil(data.length / 1024)}KB）`
      if (VIEWABLE.has(mime) && data.length <= MAX_INLINE_BYTES) {
        return { content: [{ type: 'text' as const, text: about }, { type: 'image' as const, data: data.toString('base64'), mimeType: mime }] }
      }
      // A new private folder each time, so the name can't point at or overwrite anything else
      const path = join(mkdtempSync(join(tmpdir(), 'notion-mcp-')), name.replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '_').slice(-100))
      writeFileSync(path, data, { mode: 0o600 })
      return text(`${about}\n保存先: ${path}`)
    } catch (e) {
      return fail(e)
    }
  },
)

server.registerTool(
  'notion_list_spaces',
  {
    title: 'List Notion workspaces',
    description: 'ログイン中のアカウントがアクセスできるワークスペース（space）のIDと名前を一覧する。',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  },
  async () => {
    try {
      const spaces = await listSpaces()
      const listed = new Set(spaces.map(s => s.id))
      const lines = [
        ...spaces.map(s => `- ${s.name} (space_id: ${s.id})`),
        ...[...knownSpaceIds].filter(id => !listed.has(id)).map(id => `- (取得したページから判明) (space_id: ${id})`),
      ]
      return text(lines.length ? lines.join('\n') : 'なし')
    } catch (e) {
      return fail(e)
    }
  },
)

server.registerTool(
  'notion_inspect',
  {
    title: 'Inspect Notion record structure',
    description: '診断用。ページ取得時のレコード構造（ブロックの型・キー・件数・取得エラー）と、DB の列の定義（名前・型・設定・数式の式）、保存されたビューの絞り込みと並び順、DB の行なら担当者などに入っている人の ID と名前を返す。本文は含まない。',
    inputSchema: {
      url_or_id: z.string(),
      crdt_block_id: z.string().optional().describe('このブロックの crdt_data（新しい形式の文字データ。本文の文字を含む）をそのまま付ける'),
    },
    annotations: { readOnlyHint: true },
  },
  async ({ url_or_id, crdt_block_id }) => {
    const warnings: unknown[] = []
    const origWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args)
    try {
      const id = toId(url_or_id)
      const rm: any = await notion.getPage(id, { signFileUrls: false, collectionReducerLimit: 5 })
      const raw = rm.block?.[id]
      const b: any = block(rm, id)
      // Ids and names of the people in this row's properties, to pass to person values of users the
      // database's first 100 rows don't include
      rm.notion_user ??= {}
      await fillUsers(rm)
      const userIds = new Set<string>()
      const scanUsers = (v: unknown): void => {
        if (!Array.isArray(v)) return
        if (v[0] === 'u' && typeof v[1] === 'string') userIds.add(v[1])
        else v.forEach(scanUsers)
      }
      scanUsers(Object.values(b?.properties ?? {}))
      const users = [...userIds].map(uid => {
        const u: any = getBlockValue(rm.notion_user[uid])
        return { id: uid, name: u ? [u.given_name, u.family_name].filter(Boolean).join(' ') || u.name || null : null }
      })
      const summary = {
        id,
        rawRecordKeys: raw ? Object.keys(raw) : null,
        rawValueKeys: raw?.value ? Object.keys(raw.value) : null,
        type: b?.type,
        blockKeys: b ? Object.keys(b) : null,
        propertyKeys: b?.properties ? Object.keys(b.properties) : null,
        formatKeys: b?.format ? Object.keys(b.format) : null,
        contentCount: b?.content?.length ?? 0,
        contentTypes: (b?.content ?? []).slice(0, 20).map((c: string) => block(rm, c)?.type ?? 'missing'),
        parent: { table: b?.parent_table, id: b?.parent_id },
        users,
        collection_id: b?.collection_id,
        collection_pointer: b?.format?.collection_pointer,
        view_ids: b?.view_ids,
        counts: Object.fromEntries(Object.entries(rm).map(([k, v]) => [k, Object.keys(v ?? {}).length])),
        // Key names of the first comment thread / comment (no text), for when comments don't render
        commentKeys: Object.fromEntries(
          ['discussion', 'comment'].map(t => {
            const first = Object.values<any>(rm[t] ?? {})[0]
            const v: any = first && getBlockValue(first)
            return [t, v ? Object.keys(v) : null]
          }),
        ),
        collections: Object.keys(rm.collection ?? {}).map(cid => {
          const c: any = block({ block: rm.collection } as any, cid)
          // Column names, types and settings (no row values), e.g. to see why a property can't be written or shows
          // something its records don't hold. Choices are left out as too long
          const schema = Object.entries<any>(c?.schema ?? {}).map(([pid, p]) => {
            const { name, type, collection_id, options, groups, formula, formula2, ...rest } = p
            return {
              id: pid,
              name,
              type,
              ...(collection_id && { collection_id }),
              ...(type === 'formula' && { formula: formulaText(rm, c, p) }),
              ...(Object.keys(rest).length && { settings: rest }),
            }
          })
          return { id: cid, name: c ? richText(rm, c.name) : null, schema }
        }),
        // Saved filters and sorts, e.g. to see why a view leaves rows out
        views: Object.keys(rm.collection_view ?? {}).map(vid => {
          const v: any = getBlockValue(rm.collection_view[vid])
          return { id: vid, name: v?.name, type: v?.type, filter: v?.query2?.filter, property_filters: v?.format?.property_filters, sort: v?.query2?.sort }
        }),
        collectionQuery: Object.fromEntries(
          Object.entries(rm.collection_query ?? {}).map(([cid, views]: any) => [
            cid,
            Object.fromEntries(Object.entries(views).map(([vid, q]: any) => [vid, q ? Object.keys(q) : q])),
          ]),
        ),
        warnings: warnings.map(w => JSON.stringify(w, (_k, v) => (v instanceof Error ? { message: v.message, ...(v as any).data } : v)).slice(0, 2000)),
      }
      if (crdt_block_id) {
        const [cb] = await fetchBlocks([toId(crdt_block_id)])
        Object.assign(summary, { crdt: { type: cb.type, crdt_format_version: cb.crdt_format_version, crdt_data: cb.crdt_data ?? null } })
      }
      return text(JSON.stringify(summary, null, 2))
    } catch (e) {
      return fail(e)
    } finally {
      console.warn = origWarn
    }
  },
)

// ---- Write tools: registered only with NOTION_ALLOW_WRITE=1, and only for spaces in NOTION_WRITE_SPACE_IDS

if (process.env.NOTION_ALLOW_WRITE === '1') {
  const propsSchema = z
    .record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())]))
    .describe(
      'プロパティ名 → 値。テキストはインラインの Markdown（**太字** や [リンク](URL)）が書式になる。select / status は既存の選択肢名、multi_select は配列かカンマ区切り、date は YYYY-MM-DD か YYYY-MM-DD HH:mm（範囲は .. でつなぐ。時刻のタイムゾーンは末尾に（Asia/Tokyo）のように付け、無ければこのマシンのタイムゾーン）、person はユーザー名かユーザー ID、relation はページの URL か ID、checkbox は true / false',
    )

  server.registerTool(
    'notion_create_db_row',
    {
      title: 'Create Notion database row',
      description:
        'データベースに行（ページ）を1つ追加する。プロパティと本文（Markdown: 見出し・段落・箇条書き・番号付き・ToDo・引用・コード・区切り線・表。インラインの **太字** / *斜体* / `コード` / ~~取り消し線~~ / [リンク](URL) / メンションも書式になる。メンションは @[タイトル](notion:ページID) / @[名前](user:ユーザーID) / @[2026-12-31](date)（人へのメンションは相手に通知が届くことがある））を指定できる。database にはデータベースの URL か、データベースを1つだけ含むページの URL を渡す。作成後に行を読み直して返す。',
      inputSchema: {
        database: z.string().describe('データベース（または、それを1つだけ含むページ）の URL か ID'),
        title: z.string().min(1).describe('行のタイトル'),
        properties: propsSchema.optional(),
        body: z.string().optional().describe('行の本文（Markdown）'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ database, title, properties, body }) => {
      try {
        const db = await resolveDatabase(toId(database))
        assertWritable(db.spaceId)
        const titleProp = Object.entries(db.schema).find(([, p]) => p.type === 'title')?.[1].name ?? 'title'
        const props = propertyMap(db.schema, { ...properties, [titleProp]: title }, { spaceId: db.spaceId, users: db.users })
        const userId = await currentUserId()
        const { rowId, ops } = createRowOps(db.collectionId, db.spaceId, userId, props, body)
        await submit(notion, db.spaceId, ops, 'createDbRow')
        return text(`作成しました（id: ${rowId.replace(/-/g, '')}）\nURL: ${pageUrl(rowId)}\n\n` + (await reread(rowId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_update_db_row',
    {
      title: 'Update Notion database row',
      description:
        'データベースの行のタイトルやプロパティを更新する。指定したものだけを上書きし、ほかは変えない。空文字を渡すとその値を消す。タイトルは title か、properties の「タイトル」で書き換えられる。データベースの行ではない普通のページも、title だけなら変えられる（改名）。更新後に読み直して返す。',
      inputSchema: {
        page: z.string().describe('行（ページ）の URL か ID。普通のページなら title だけ指定できる'),
        title: z.string().min(1).optional().describe('新しいタイトル'),
        properties: propsSchema.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ page, title, properties }) => {
      try {
        if (!title && !Object.keys(properties ?? {}).length) throw new Error('title か properties のどちらかを指定してください。')
        const rowId = toId(page)
        // A row's page payload includes its parent collection (schema)
        const rm = await loadPage(rowId, 1)
        const row: any = block(rm, rowId)
        if (!row) throw new Error('ページが見つかりません（権限がないか、IDが違う可能性があります）')
        if (row.parent_table !== 'collection') {
          // A plain page has no properties but its title, so only renaming applies
          if (row.type !== 'page') throw new Error('ページではありません。')
          if (!title || Object.keys(properties ?? {}).length) {
            throw new Error('データベースの行ではないので、変えられるのはタイトルだけです。title だけを指定してください。')
          }
          assertWritable(row.space_id)
          await submit(notion, row.space_id, renamePageOps(rowId, row.space_id, await currentUserId(), title), 'renamePage')
          return text('タイトルを変えました\n\n' + (await reread(rowId)))
        }
        assertWritable(row.space_id)
        const db = databaseInfo(rm, row.parent_id)
        // Same as create: put the title under the title column's own name, which may be empty
        const titleProp = Object.values(db.schema).find(p => p.type === 'title')?.name ?? 'title'
        const input = { ...(properties as Record<string, PropInput>), ...(title && { [titleProp]: title }) }
        const props = propertyMap(db.schema, input, { spaceId: row.space_id, users: db.users })
        await submit(notion, row.space_id, updateRowOps(rowId, row.space_id, await currentUserId(), props), 'updateDbRow')
        return text('更新しました\n\n' + (await reread(rowId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_create_page',
    {
      title: 'Create Notion page',
      description:
        '指定したページの下に、子ページ（データベースの行ではない普通のページ）を1つ作る。親ページの本文の末尾に入る。本文は Markdown（notion_append_blocks と同じ書き方）。データベースに行を作るときは notion_create_db_row を使う。作成後に新しいページを読み直して返す。',
      inputSchema: {
        parent: z.string().describe('親ページの URL か ID'),
        title: z.string().min(1).describe('ページのタイトル'),
        body: z.string().optional().describe('ページの本文（Markdown）'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ parent, title, body }) => {
      try {
        const parentId = toId(parent)
        const rm: any = await notion.getPage(parentId, { signFileUrls: false, fetchCollections: false })
        const p: any = block(rm, parentId)
        if (!p) throw new Error('親ページが見つかりません（権限がないか、IDが違う可能性があります）')
        if (p.type !== 'page') {
          throw new Error(
            isCollectionView(p) ? 'データベースの下には作れません。行を作るときは notion_create_db_row を使ってください。' : '親にはページを指定してください。',
          )
        }
        assertWritable(p.space_id)
        const { pageId, ops } = createPageOps(parentId, p.space_id, await currentUserId(), title, body)
        await submit(notion, p.space_id, ops, 'createPage')
        return text(`作成しました（id: ${pageId.replace(/-/g, '')}）\nURL: ${pageUrl(pageId)}\n\n` + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_append_blocks',
    {
      title: 'Append blocks to Notion page',
      description:
        'ページに Markdown（見出し・段落・箇条書き・番号付き・ToDo・引用・コード・区切り線・表。インラインの **太字** / *斜体* / `コード` / ~~取り消し線~~ / [リンク](URL) / メンションも書式になる。メンションは @[タイトル](notion:ページID) / @[名前](user:ユーザーID) / @[2026-12-31](date)（人へのメンションは相手に通知が届くことがある））をブロックとして追加する。既定は末尾。position: "start" でページの先頭に入れる。after にブロック ID を渡すと、そのブロックの直後に挿入する（ID は notion_get_page の block_ids で調べる）。追加後にページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('追加先ページの URL か ID'),
        markdown: z.string().min(1),
        after: z.string().optional().describe('このブロックの直後に挿入する（ブロック ID）。省略時はページの末尾'),
        position: z.enum(['end', 'start']).default('end').describe('after を指定しないときの位置。end は末尾、start はページの先頭'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ page, markdown, after, position }) => {
      try {
        const pageId = toId(page)
        const rm: any = await notion.getPage(pageId, { signFileUrls: false, fetchCollections: false })
        const b: any = block(rm, pageId)
        if (!b) throw new Error('ページが見つかりません（権限がないか、IDが違う可能性があります）')
        if (isCollectionView(b)) throw new Error('データベースには追加できません。行を作るときは notion_create_db_row を使ってください。')
        assertWritable(b.space_id)
        let parentId = pageId
        let afterId: string | undefined
        let beforeId: string | undefined
        if (after && position === 'start') throw new Error('after と position: "start" は一緒に指定できません。')
        // Before the first live block; an empty page just gets them appended
        if (position === 'start') beforeId = (b.content ?? []).find((id: string) => (block(rm, id) as any)?.alive !== false)
        if (after) {
          afterId = toId(after)
          const [a] = await fetchBlocks([afterId])
          // Markdown tables become a table block, which would end up nested inside the table
          if (a.type === 'table_row') throw new Error('表の行の後ろには追加できません。表に行を足すときは notion_add_table_row を使ってください。')
          if (a.parent_table !== 'block' || a.space_id !== b.space_id) throw new Error('after のブロックはこのページの本文のブロックを指定してください。')
          parentId = a.parent_id
        }
        await submit(notion, b.space_id, appendOps(markdown, parentId, b.space_id, await currentUserId(), afterId, beforeId), 'appendBlocks')
        return text('追加しました\n\n' + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_replace_blocks',
    {
      title: 'Replace Notion blocks',
      description:
        '本文のブロックを、同じ位置で新しい Markdown に置き換える（古いブロックは削除され、新しいブロックが作られる。ブロックに付いていたコメントは消える）。block_ids は同じ親の下で連続したブロックを、上から順に指定する（ID は notion_get_page の block_ids で調べる）。作り直せない種類のブロック（画像・トグル・DB など）が含まれる場合はエラーにする。太字・斜体・コード・取り消し線・リンクは Markdown で書けば作り直せる。メンションも、読み取りで出る @[…](…) の形のまま書けば残る。markdown に無いメンションと、数式・文字色は失われるので、その場合は allow_format_loss: true が必要。置き換え後にページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('対象のページの URL か ID（読み直しに使う）'),
        block_ids: z.array(z.string()).min(1).describe('置き換えるブロックの ID（同じ親の下で連続したもの）'),
        markdown: z.string().min(1).describe('置き換え後の内容（Markdown）'),
        allow_format_loss: z.boolean().default(false).describe('true で、markdown に無いメンションと、数式・文字色が消えるのを許す'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ page, block_ids, markdown, allow_format_loss }) => {
      try {
        const pageId = toId(page)
        const targets = await fetchBlocks(block_ids.map(toId))
        if (targets.some(t => t.type === 'table_row')) {
          throw new Error('表の行は置き換えられません（表の中に表ができます）。セルは notion_update_table_cell、行の追加は notion_add_table_row を使ってください。')
        }
        const { parentId, spaceId, ordered } = await siblingsInOrder(targets)
        assertWritable(spaceId)
        const blocks = markdownToBlocks(markdown)
        if (!blocks.length) throw new Error('置き換える内容が空です。消すだけなら notion_delete_blocks を使ってください。')
        const problems = await rebuildProblems(ordered, segmentsOf(blocks))
        if (problems.unsupported.length) {
          throw new Error(`作り直せない種類のブロックが含まれています: ${problems.unsupported.join(', ')}。対象から外すか、notion_delete_blocks で個別に消してください。`)
        }
        if (problems.formatted.length && !allow_format_loss) {
          throw new Error(
            `置き換えると失われるものがあります: ${problems.formatted.join(' / ')}。メンションは、読み取りで出る @[…](…) の形のまま markdown に書けば残ります。消えてよければ allow_format_loss: true で再実行してください。`,
          )
        }
        const userId = await currentUserId()
        // Insert after the last target, then remove the targets: only listAfter / listRemove are needed
        const ops = [
          ...blockOps(blocks, parentId, spaceId, userId, ordered[ordered.length - 1].id),
          ...deleteOps(ordered.map(t => ({ id: t.id, parentId, parentTable: 'block' })), spaceId, userId),
        ]
        await submit(notion, spaceId, ops, 'replaceBlocks')
        return text(`${ordered.length} 個のブロックを置き換えました\n\n` + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_replace_text',
    {
      title: 'Replace text inside a Notion block',
      description:
        '本文のブロックの中の文字列を1か所だけ書き換える。ブロックは作り直さないので、ほかの文字の書式・メンション・付いているコメントは残る。文章の一部を直すときは notion_replace_blocks よりこちらを使う。old_text は書式の記号を除いた文字のとおりに、ブロックの中で1か所に決まる長さで指定する。new_text は old_text 全体に付いていた書式とコメントを引き継ぎ、インラインの Markdown（太字・リンクなど）も書ける（コードブロックではそのままの文字になる）。表は、行（table_row）の ID と column を指定する。書いたあとブロックを読み直して返す。',
      inputSchema: {
        block_id: z.string().describe('ブロックの ID（notion_get_page の block_ids で調べる）'),
        old_text: z.string().min(1).describe('今ある文字列'),
        new_text: z.string().describe('書き換えたあとの文字列。空文字なら old_text を消す'),
        column: z.string().optional().describe('表の行のとき: 何列目か（1 始まり）、見出しの文字、または列の ID'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ block_id, old_text, new_text, column }) => {
      try {
        const id = toId(block_id)
        const [b] = await fetchBlocks([id])
        assertWritable(b.space_id)
        if (b.type === 'page' || isCollectionView(b)) throw new Error('ページやデータベースのタイトルは notion_update_db_row で変えてください。')
        let prop = 'title'
        if (b.type === 'table_row') {
          if (!column) throw new Error('表の行では column を指定してください。')
          const [table] = await fetchBlocks([b.parent_id])
          prop = await resolveColumn(table, column)
        } else if (column) throw new Error(`column は表の行（table_row）のときだけ指定できます（このブロックは ${b.type}）。`)
        const next = replaceText(b.properties?.[prop] ?? [], old_text, new_text, b.type === 'code' || b.type === 'equation')
        await submit(notion, b.space_id, updateRowOps(id, b.space_id, await currentUserId(), { [prop]: next }), 'replaceText')
        const rm: any = { block: await fetchRecords('block', [id]), notion_user: {} }
        const saved: any = (block(rm, id) as any)?.properties?.[prop] ?? []
        await fillUsers(rm)
        await fillRelationTitles(rm)
        const warning = canonical(saved) === canonical(next) ? '' : '\n\n⚠️ 読み直した内容が、送ったものと一致しません。書式やコメントが変わっていないか、ページを確かめてください。'
        return text(`書き換えました（${b.type}）${warning}\n\n${richText(rm, saved)}`)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_delete_blocks',
    {
      title: 'Delete Notion blocks',
      description:
        '本文のブロックを削除する（ブラウザの削除と同じで、ページの履歴から戻せる）。子ページや DB の行は notion_delete_page を使う。埋め込みの DB は削除できない。削除後にページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('対象のページの URL か ID（読み直しに使う）'),
        block_ids: z.array(z.string()).min(1).describe('削除するブロックの ID（notion_get_page の block_ids で調べる）'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ page, block_ids }) => {
      try {
        const pageId = toId(page)
        const targets = await fetchBlocks(block_ids.map(toId))
        for (const t of targets) {
          if (t.type === 'page') throw new Error(`${t.id} はページです。notion_delete_page を使ってください。`)
          if (isCollectionView(t)) throw new Error(`${t.id} はデータベースです。データベースの削除はできません。`)
          if (t.parent_table !== 'block') throw new Error(`${t.id} は本文のブロックではありません。`)
        }
        const spaceId = targets[0].space_id
        if (targets.some(t => t.space_id !== spaceId)) throw new Error('別々のワークスペースのブロックは一度に削除できません。')
        assertWritable(spaceId)
        const ops = deleteOps(targets.map(t => ({ id: t.id, parentId: t.parent_id, parentTable: 'block' })), spaceId, await currentUserId())
        await submit(notion, spaceId, ops, 'deleteBlocks')
        return text(`${targets.length} 個のブロックを削除しました（ID: ${targets.map(t => t.id.replace(/-/g, '')).join(', ')}）\n\n` + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_delete_page',
    {
      title: 'Delete Notion page',
      description:
        'ページ、またはデータベースの行をゴミ箱に移す（ブラウザの削除と同じで、ゴミ箱から戻せる。完全な削除はしない）。データベースそのもの・ワークスペース直下のページは対象外。',
      inputSchema: {
        page: z.string().describe('ゴミ箱に移すページ（または DB の行）の URL か ID'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ page }) => {
      try {
        const [p] = await fetchBlocks([toId(page)])
        if (isCollectionView(p)) throw new Error('データベースそのものは削除できません。')
        if (p.type !== 'page') throw new Error(`ページではありません（${p.type}）。本文のブロックは notion_delete_blocks を使ってください。`)
        if (p.parent_table !== 'block' && p.parent_table !== 'collection') throw new Error('ワークスペース直下のページは削除できません。')
        assertWritable(p.space_id)
        const title = richText({} as any, p.properties?.title) || 'Untitled'
        await submit(notion, p.space_id, deleteOps([{ id: p.id, parentId: p.parent_id, parentTable: p.parent_table }], p.space_id, await currentUserId()), 'deletePage')
        return text(`「${title}」（id: ${p.id.replace(/-/g, '')}）をゴミ箱に移しました。戻すときは、この id を notion_restore_page に渡してください。`)
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_restore_page',
    {
      title: 'Restore Notion page from trash',
      description:
        'ゴミ箱にあるページ、またはデータベースの行を、元の場所に戻す。親のページやデータベースもゴミ箱にあるときは、先に親を戻す。完全に削除されたページは戻せない。戻したあとにページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('戻すページ（または DB の行）の URL か ID。notion_delete_page の結果に出る id が使える'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ page }) => {
      try {
        const id = toId(page)
        const p = await readBlock(id)
        if (!p) throw new Error('ページが見つかりません（権限がないか、ID が違う可能性があります）')
        if (p.type !== 'page') throw new Error(`ページではありません（${p.type}）。この道具で戻せるのは、ページと DB の行だけです。`)
        assertWritable(p.space_id)
        if (p.alive !== false) throw new Error('このページはゴミ箱にありません。')
        if (p.deleted_from_trash_time) throw new Error('このページはゴミ箱からも削除されているため、戻せません。')
        const dead = (await ancestorsOf(p)).find(a => a.alive === false)
        if (dead) {
          throw new Error(`親の「${recordTitle(dead)}」（id: ${dead.id.replace(/-/g, '')}）もゴミ箱にあります。先に親を戻してください。`)
        }
        await restorePage(notion, p.space_id, id)
        const [back] = await fetchBlocks([id])
        const parent = back.parent_table === 'block' ? await readBlock(back.parent_id) : undefined
        const moved = back.parent_id !== p.parent_id ? '\n注意: 元とは別の場所に戻りました。' : ''
        const unlisted = parent && !parent.content?.includes(id) ? '\n注意: 親ページの本文に、このページへのリンクが入っていません。' : ''
        return text(`ゴミ箱から戻しました（id: ${id.replace(/-/g, '')}）\nURL: ${pageUrl(id)}${moved}${unlisted}\n\n` + (await reread(id)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_move_page',
    {
      title: 'Move Notion page',
      description:
        'ページ、またはデータベースの行を、同じワークスペースの別のページの下（本文の末尾）かデータベースに移す。本文・コメント・子ページはそのまま付いていき、URL も変わらない。見られる人は移動先の共有設定に合わせて変わることがある。行をページの下に移すと、タイトル以外の列の値は表示されなくなる（元のデータベースに戻せばまた出るが、自動で付く ID の列は新しい番号になる）。別のデータベースへの行の移動（列の値が引き継がれない）・データベースそのもの・ワークスペース直下のページは対象外。',
      inputSchema: {
        page: z.string().describe('移すページ（または DB の行）の URL か ID'),
        to: z.string().describe('移動先のページかデータベースの URL か ID'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ page, to }) => {
      try {
        const [p, dest] = await fetchBlocks([toId(page), toId(to)])
        if (isCollectionView(p)) throw new Error('データベースそのものは移動できません。')
        if (p.type !== 'page') throw new Error(`ページではありません（${p.type}）。`)
        if (p.parent_table !== 'block' && p.parent_table !== 'collection') throw new Error('ワークスペース直下のページは移動できません。')
        if (dest.type !== 'page' && !isCollectionView(dest)) throw new Error('移動先にはページかデータベースを指定してください。')
        assertWritable(p.space_id)
        if (dest.space_id !== p.space_id) throw new Error('別のワークスペースへは移動できません。')
        const above = await ancestorsOf(dest)
        if (above.some(a => a.alive === false)) throw new Error('移動先は、ゴミ箱にあるページの下です。')
        if (dest.id === p.id || above.some(a => a.id === p.id)) throw new Error('ページを、自分自身やその下のページには移動できません。')
        const target = isCollectionView(dest)
          ? { id: (await resolveDatabase(dest.id)).collectionId, table: 'collection' as const }
          : { id: dest.id as string, table: 'block' as const }
        if (p.parent_id === target.id && (target.table === 'collection' || dest.content?.includes(p.id))) throw new Error('このページは、すでにその場所にあります。')
        if (p.parent_table === 'collection' && target.table === 'collection') {
          throw new Error('別のデータベースへの行の移動には対応していません（列の値が引き継がれないため）。')
        }
        const from = (await readRecord(p.parent_table, p.parent_id)) ?? {}
        const into = target.table === 'block' ? dest : ((await readRecord('collection', target.id)) ?? {})
        await submit(
          notion,
          p.space_id,
          movePageOps({ id: p.id, parentId: p.parent_id, parentTable: p.parent_table }, target, p.space_id, await currentUserId()),
          'movePage',
        )
        const hidden =
          p.parent_table === 'collection' && Object.keys(p.properties ?? {}).some(k => k !== 'title')
            ? '\n注意: 行ではなくなったので、タイトル以外の列の値は表示されません。元のデータベースに戻せばまた表示されます' +
              (Object.values<any>(from.schema ?? {}).some(c => c.type === 'auto_increment_id') ? '（自動で付く ID は新しい番号になります）。' : '。')
            : ''
        return text(
          `「${recordTitle(p)}」を「${recordTitle(from)}」から「${recordTitle(into)}」へ移しました（id: ${p.id.replace(/-/g, '')}）\nURL: ${pageUrl(p.id)}${hidden}\n\n` +
            (await reread(p.id)),
        )
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_add_comment',
    {
      title: 'Add Notion comment',
      description:
        'ページにコメントする。discussion_id を渡すとそのスレッドに返信する（スレッドの ID は notion_get_page の末尾の「コメント」に出る）。block_id と quote を渡すと、そのブロックの quote の文字列を選んだ新しいコメントになる（ブロックの ID は notion_get_page の block_ids で調べる。quote は書式を除いた文字のとおりに、ブロックの中で1か所に決まる長さで指定する）。どれも省略するとページ全体への新しいコメント。本文はインラインの Markdown（太字・斜体・コード・取り消し線・リンク・メンション）が使える。人へのメンションは @[名前](user:ユーザーID) で、相手に通知が届くことがある（ID は、その人のコメントやメンションの読み取り結果か、担当者などに入っている行の notion_inspect で分かる）。投稿後にページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('コメントするページの URL か ID'),
        text: z.string().min(1).describe('コメントの本文'),
        discussion_id: z.string().optional().describe('返信するスレッドの ID'),
        block_id: z.string().optional().describe('文字を選んでコメントするときのブロックの ID（quote と一緒に指定）'),
        quote: z.string().optional().describe('コメントを付ける文字列（block_id と一緒に指定）'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ page, text: body, discussion_id, block_id, quote }) => {
      try {
        const pageId = toId(page)
        const rm: any = await loadPage(pageId, 1)
        const p: any = block(rm, pageId)
        if (!p) throw new Error('ページが見つかりません（権限がないか、IDが違う可能性があります）')
        assertWritable(p.space_id)
        const userId = await currentUserId()
        let ops
        if (discussion_id) {
          const d = threadOnPage(rm, pageId, toId(discussion_id))
          ops = commentOps(d.id, body, p.space_id, userId)
        } else if (block_id || quote) {
          if (!block_id || !quote) throw new Error('文字を選んでコメントするときは、block_id と quote の両方を指定してください。')
          const blockId = toId(block_id)
          if (!pageBlockIds(rm, pageId).has(blockId)) throw new Error('そのブロックはこのページの本文にありません。')
          const [target] = await fetchBlocks([blockId])
          ops = inlineThreadOps(target, quote, body, p.space_id, userId).ops
        } else {
          ops = newThreadOps(pageId, body, p.space_id, userId).ops
        }
        await submit(notion, p.space_id, ops, 'addComment')
        return text('コメントしました\n\n' + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_resolve_comment',
    {
      title: 'Resolve Notion comment thread',
      description: 'コメントのスレッドを解決済みにする（resolved: false で未解決に戻す）。スレッドの ID は notion_get_page の末尾の「コメント」に出る。',
      inputSchema: {
        page: z.string().describe('スレッドがあるページの URL か ID'),
        discussion_id: z.string().describe('スレッドの ID'),
        resolved: z.boolean().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ page, discussion_id, resolved }) => {
      try {
        const pageId = toId(page)
        const rm: any = await loadPage(pageId, 1)
        const d = threadOnPage(rm, pageId, toId(discussion_id))
        assertWritable(d.space_id)
        await submit(notion, d.space_id, resolveOps(d.id, resolved, d.space_id), 'resolveComment')
        return text(`${resolved ? '解決済みにしました' : '未解決に戻しました'}\n\n` + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_delete_comment',
    {
      title: 'Delete Notion comment',
      description:
        '自分のコメントを1件削除する（ブラウザの「コメントを削除」と同じ）。本文が消え、元に戻せない。消した本文は結果の先頭に返すので、必要ならコメントし直す。コメントの ID は notion_get_page の末尾の「コメント」に出る。スレッドの最後のコメントを消すと、スレッドも表示されなくなる。削除後にページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('コメントがあるページの URL か ID'),
        comment_id: z.string().describe('コメントの ID'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ page, comment_id }) => {
      try {
        const pageId = toId(page)
        const rm: any = await loadPage(pageId, 1)
        const commentId = toId(comment_id)
        const c: any = getBlockValue(rm.comment?.[commentId])
        if (!c || c.alive === false || c.deleted_at) throw new Error(`このページにコメント ${commentId} が見つかりません（削除済みの可能性があります）。`)
        const d = threadOnPage(rm, pageId, c.parent_id)
        assertWritable(c.space_id)
        if (c.created_by_id !== (await currentUserId())) throw new Error('自分のコメントだけ削除できます。')
        const body = richText(rm, c.text)
        const onPage = (getBlockValue(rm.block?.[d.parent_id]) as any)?.type === 'page'
        const ops = onPage ? deleteCommentOps(c.id, c.space_id) : removeCommentOps(c.id, d.id, c.space_id)
        await submit(notion, c.space_id, ops, 'deleteComment')
        return text(`コメントを削除しました。消した本文:\n${body}\n\n` + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_update_table_cell',
    {
      title: 'Update Notion table cell',
      description:
        '表（Notion の table ブロック）のセルを1つ書き換える。行の ID と列は notion_get_page の block_ids: true で調べる（表の行に、列の番号・ID・見出しと、各セルの今の値、行の last_edited_time が出る）。mode: append は今の値の末尾に改行して足すので、メンションなどの書式は残る。replace は丸ごと置き換える。文字はインラインの Markdown（太字・リンクなど）で、改行は \\n。expected_last_edited_time を渡すと、読んだあとに行が変わっていたら書かずにエラーにする。書いたあとページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('表があるページの URL か ID（読み直しに使う）'),
        row_id: z.string().describe('行（table_row）の ID'),
        column: z.string().describe('列。何列目か（1 始まり）、見出しの文字、または列の ID'),
        text: z.string().describe('書く文字（インラインの Markdown。改行は \\n）'),
        mode: z.enum(['replace', 'append']).default('replace'),
        expected_last_edited_time: z.number().optional().describe('読んだときの行の last_edited_time。変わっていたらエラーにする'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    async ({ page, row_id, column, text: body, mode, expected_last_edited_time }) => {
      try {
        const pageId = toId(page)
        const [row] = await fetchBlocks([toId(row_id)])
        if (row.type !== 'table_row') throw new Error(`表の行（table_row）ではありません（${row.type}）。`)
        const [table] = await fetchBlocks([row.parent_id])
        assertWritable(row.space_id)
        if (expected_last_edited_time !== undefined && row.last_edited_time !== expected_last_edited_time) {
          throw new Error(
            `読んだあとにこの行が更新されています（last_edited_time: ${expected_last_edited_time} → ${row.last_edited_time}）。読み直してから書いてください。`,
          )
        }
        const colId = await resolveColumn(table, column)
        const current: unknown[][] = row.properties?.[colId] ?? []
        const added = cellValue(body)
        const value = mode === 'append' && current.length ? [...current, ['\n'], ...added] : added
        await submit(notion, row.space_id, updateRowOps(row.id, row.space_id, await currentUserId(), { [colId]: value }), 'updateTableCell')
        return text('セルを書き換えました\n\n' + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )

  server.registerTool(
    'notion_add_table_row',
    {
      title: 'Add Notion table row',
      description:
        '表（Notion の table ブロック）に行を1つ足す。cells は列の順に並べたセルの文字（インラインの Markdown。改行は \\n。足りない列は空）。after に行の ID を渡すとその直後、省略すると末尾に足す。表の ID は notion_get_page の block_ids: true で調べる。書いたあとページを読み直して返す。',
      inputSchema: {
        page: z.string().describe('表があるページの URL か ID（読み直しに使う）'),
        table_id: z.string().describe('表（table）の ID'),
        cells: z.array(z.string()).min(1).describe('列の順のセルの文字'),
        after: z.string().optional().describe('この行の直後に足す（行の ID）。省略時は末尾'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ page, table_id, cells, after }) => {
      try {
        const pageId = toId(page)
        const [table] = await fetchBlocks([toId(table_id)])
        if (table.type !== 'table') throw new Error(`表（table）ではありません（${table.type}）。`)
        assertWritable(table.space_id)
        const columns: string[] = table.format?.table_block_column_order ?? []
        if (cells.length > columns.length) throw new Error(`この表の列は ${columns.length} 列です。cells が ${cells.length} 個あります。`)
        const afterId = after ? toId(after) : undefined
        if (afterId && !(table.content ?? []).includes(afterId)) throw new Error('after の行がこの表にありません。')
        await submit(notion, table.space_id, addTableRowOps(table.id, columns, cells, table.space_id, await currentUserId(), afterId), 'addTableRow')
        return text('行を足しました\n\n' + (await reread(pageId)))
      } catch (e) {
        return fail(e)
      }
    },
  )
}

// Column id from "2" (1-based position), a column id, or the header row's text
async function resolveColumn(table: any, column: string): Promise<string> {
  const order: string[] = table.format?.table_block_column_order ?? []
  if (/^\d+$/.test(column)) {
    const id = order[Number(column) - 1]
    if (!id) throw new Error(`この表の列は ${order.length} 列です（${column} 列目はありません）。`)
    return id
  }
  if (order.includes(column)) return column
  if (table.format?.table_block_column_header && table.content?.length) {
    const [header] = await fetchBlocks([table.content[0]])
    const hits = order.filter(c => richText({} as any, header.properties?.[c]).trim() === column.trim())
    if (hits.length === 1) return hits[0]
  }
  throw new Error(`列「${column}」が見つかりません。何列目か（1 始まり）、見出しの文字、または列の ID で指定してください。`)
}

// A comment thread that belongs to this page (the page itself or a block in its body)
function threadOnPage(rm: any, pageId: string, discussionId: string) {
  const d: any = getBlockValue(rm.discussion?.[discussionId])
  if (!d || d.alive === false || !pageBlockIds(rm, pageId).has(d.parent_id)) {
    throw new Error(`このページにスレッド ${discussionId} が見つかりません。notion_get_page の「コメント」に出るスレッドの ID を指定してください。`)
  }
  return d
}

const reread = async (id: string) => renderPage(await loadPage(id, 50), id, 50)

// Current values of blocks, in the order given. Missing or already deleted blocks are an error
async function fetchBlocks(ids: string[]): Promise<any[]> {
  const res: any = await notion.getBlocks(ids)
  return ids.map(id => {
    const b: any = getBlockValue(res?.recordMap?.block?.[id])
    if (!b || b.alive === false) throw new Error(`ブロックが見つかりません（削除済みか、権限がないか、ID が違う可能性があります）: ${id}`)
    return b
  })
}

// One block or database record as it is now, deleted or not. Undefined when it can't be read
async function readRecord(table: string, id: string): Promise<any> {
  if (table === 'block') return getBlockValue(((await notion.getBlocks([id])) as any)?.recordMap?.block?.[id])
  return getBlockValue((await fetchRecords(table, [id]))[id] as any)
}
const readBlock = (id: string) => readRecord('block', id)

// Pages, blocks and databases above a record, nearest first, up to the workspace or the first one that can't be read
async function ancestorsOf(b: any): Promise<any[]> {
  const out: any[] = []
  const seen = new Set<string>([b.id])
  while (['block', 'collection'].includes(b.parent_table) && !seen.has(b.parent_id)) {
    seen.add(b.parent_id)
    b = await readRecord(b.parent_table, b.parent_id)
    if (!b) break
    out.push(b)
  }
  return out
}

// Title of a page, or name of a database (collection)
const recordTitle = (r: any) => richText({} as any, r.properties?.title ?? r.name) || 'Untitled'

// Checks that the blocks are consecutive children of one parent block, and returns them in document order
async function siblingsInOrder(targets: any[]) {
  const parentId: string = targets[0].parent_id
  const spaceId: string = targets[0].space_id
  if (targets.some(t => t.parent_table !== 'block' || t.parent_id !== parentId)) {
    throw new Error('置き換えるブロックは、同じ親の下にある本文のブロックにしてください。')
  }
  const [parent] = await fetchBlocks([parentId])
  const content: string[] = (parent.content ?? []).filter((id: string) => id)
  const idx = targets.map(t => content.indexOf(t.id)).sort((a, b) => a - b)
  if (idx[0] < 0) throw new Error('親ブロックの中にブロックが見つかりません。')
  // Deleted siblings may sit between live ones, so contiguity is checked over live blocks only
  const live = new Set((await fetchBlocksLenient(content.slice(idx[0], idx[idx.length - 1] + 1))).map(b => b.id))
  const span = content.slice(idx[0], idx[idx.length - 1] + 1).filter(id => live.has(id))
  if (span.length !== targets.length) throw new Error('置き換えるブロックは連続したものにしてください（間に別のブロックがあります）。')
  const byId = new Map(targets.map(t => [t.id, t]))
  return { parentId, spaceId, ordered: span.map(id => byId.get(id)) }
}

async function fetchBlocksLenient(ids: string[]): Promise<any[]> {
  if (!ids.length) return []
  const res: any = await notion.getBlocks(ids)
  return ids.map(id => getBlockValue(res?.recordMap?.block?.[id]) as any).filter(b => b && b.alive !== false)
}

const describeMark = (m: any[]): string =>
  ['p', 'u', 'd'].includes(m[0]) ? `メンション ${richText({} as any, [['‣', [m]]] as any)}` : m[0] === 'e' ? '数式' : m[0] === 'h' ? '文字色' : m[0] === 'm' ? 'コメントの印' : `書式 ${m[0]}`

// Blocks (including nested children) that a replace would lose: unsupported types, and inline formatting and mentions
// that the new text (next) doesn't have
async function rebuildProblems(blocks: any[], next: unknown[]) {
  const unsupported: string[] = []
  const formatted: string[] = []
  const visit = async (bs: any[]) => {
    for (const b of bs) {
      // A toggle heading would come back as a plain heading with its blocks moved out from under it
      const toggle = !!b.format?.toggleable
      const label = `${b.id.replace(/-/g, '')}（${b.type}${toggle ? '・トグル' : ''}）`
      if (!REBUILDABLE_TYPES.has(b.type) || toggle) unsupported.push(label)
      // Table rows keep their cells under column ids instead of title
      const texts: any[][] = b.type === 'table_row' ? Object.values(b.properties ?? {}) : [b.properties?.title ?? []]
      const lost = lostMarks(texts.flat(), next)
      if (lost.length) formatted.push(`${label}: ${[...new Set(lost.map(describeMark))].join('、')}`)
      if (b.content?.length) await visit(await fetchBlocksLenient(b.content))
    }
  }
  await visit(blocks)
  return { unsupported, formatted }
}

let cachedUserId = process.env.NOTION_ACTIVE_USER || undefined
async function currentUserId() {
  if (cachedUserId) return cachedUserId
  const res: any = await notion.fetch({ endpoint: 'getSpaces', body: {} })
  const ids = Object.keys(res ?? {})
  if (ids.length !== 1) throw new Error('ログイン中のユーザーを決められません。NOTION_ACTIVE_USER を設定してください。')
  return (cachedUserId = ids[0])
}

// The database block behind a URL: the database itself, or the only database on a page
function databaseBlock(rm: any, id: string): any {
  let b: any = block(rm, id)
  if (b && !isCollectionView(b)) {
    const dbs = (b.content ?? []).map((c: string) => block(rm, c)).filter((c: any) => isCollectionView(c))
    if (dbs.length !== 1) throw new Error(dbs.length ? 'このページにはデータベースが複数あります。データベース自体の URL を指定してください。' : 'データベースが見つかりません。')
    b = dbs[0]
  }
  if (!b) throw new Error('データベースが見つかりません（権限がないか、IDが違う可能性があります）')
  return b
}

async function resolveDatabase(id: string) {
  const rm = await loadPage(id, 100)
  return databaseInfo(rm, collectionOf(rm, databaseBlock(rm, id)).id)
}

// Schema and the users seen in the loaded rows (used to resolve person values by name)
function databaseInfo(rm: any, collectionId: string) {
  const collection: any = getBlockValue(rm.collection?.[collectionId])
  if (!collection?.schema) throw new Error('データベースの定義（スキーマ）を読めませんでした。')
  const users = Object.values<any>(rm.notion_user ?? {})
    .map(r => getBlockValue(r) as any)
    .filter(Boolean)
    .map(u => ({ id: u.id, name: [u.given_name, u.family_name].filter(Boolean).join(' ') || u.name || u.id, email: u.email }))
  const schema: Record<string, { name: string; type: string; options?: Array<{ id: string; value: string }> }> = collection.schema
  return { collectionId, schema, spaceId: collection.space_id as string, users }
}

// Query one view per database, with grouping removed so that every row comes back as a flat list
async function loadPage(id: string, rowLimit: number, preferredViewId?: string) {
  const rm: any = await notion.getPage(id, { signFileUrls: false, fetchCollections: false })
  for (const key of ['collection', 'collection_view', 'collection_query', 'notion_user']) rm[key] ??= {}
  for (const rec of Object.values<any>(rm.block)) {
    const spaceId = getBlockValue(rec)?.space_id
    if (spaceId) knownSpaceIds.add(spaceId)
  }
  const dbBlocks = Object.keys(rm.block)
    .map(k => block(rm, k))
    .filter((b): b is NonNullable<typeof b> => isCollectionView(b))
  for (const b of dbBlocks) {
    const { id: collectionId } = collectionOf(rm, b)
    const views: string[] = (b as any).view_ids ?? []
    const viewId = b.id === id && preferredViewId && views.includes(preferredViewId) ? preferredViewId : views[0]
    if (!collectionId || !viewId) continue
    const view: any = getBlockValue(rm.collection_view[viewId])
    const flatView = view && {
      ...view,
      type: 'table',
      format: { ...view.format, collection_group_by: undefined, board_columns_by: undefined },
    }
    try {
      if (!getBlockValue<any>(rm.collection[collectionId])?.schema) Object.assign(rm.collection, await fetchRecords('collection', [collectionId]))
      const collection = getBlockValue(rm.collection[collectionId]) as any
      const computed = collection ? computedColumns(rm, collection, viewId) : []
      // One row more than shown, so the renderer can tell a cut-off list from a complete one (the total rarely comes back)
      const res: any = await queryRows(rm, collectionId, viewId, flatView, computed, {
        limit: rowLimit + 1,
        spaceId: (b as any).space_id,
      })
      for (const key of ['block', 'collection', 'collection_view', 'notion_user']) {
        rm[key] = { ...rm[key], ...res.recordMap?.[key] }
      }
      rm.collection_query[collectionId] = { ...rm.collection_query[collectionId], [viewId]: res.result?.reducerResults }
    } catch (e) {
      rm.collection_query[collectionId] = { ...rm.collection_query[collectionId], [viewId]: { error: (e as Error).message } }
    }
  }
  await fillComments(rm, id)
  await fillRowComputed(rm, id)
  await fillUsers(rm)
  await fillRelationTitles(rm)
  await signFileUrls(rm, id)
  return rm
}

// getCollectionData, plus the results of the given formula / rollup columns, kept in rm.computed. The server computes
// them only for columns the query uses, and returns them per row in propertyResultCache. Counting a column uses it
// without changing which rows come back or their order, which a sort or a filter could
async function queryRows(
  rm: any,
  collectionId: string,
  viewId: string,
  view: any,
  computed: string[],
  opts: { limit: number; searchQuery?: string; spaceId?: string },
): Promise<any> {
  const run = (ids: string[]) => {
    const reducers = {
      collection_group_results: { type: 'results', limit: opts.limit, loadContentCover: true },
      ...Object.fromEntries(ids.map((property, i) => [`computed_${i}`, { type: 'aggregation', aggregation: { property, aggregator: 'not_empty' } }])),
    }
    // The library spreads query2 over its own loader, so reducers given there take the place of its default
    return notion.getCollectionData(collectionId, viewId, ids.length ? { ...view, query2: { ...view?.query2, reducers } } : view, opts)
  }
  let res: any
  try {
    res = await run(computed)
  } catch (e) {
    const status = (e as any)?.response?.status ?? (e as any)?.status
    if (!computed.length || !(status === 400 || status >= 500)) throw e
    // Better the rows without these columns than no rows
    res = await run([])
  }
  keepComputed(rm, res)
  return res
}

// Keys are "<column id>:<kind>": 1 for a formula, 2 for a rollup (0 is the old formula format)
function keepComputed(rm: any, res: any) {
  rm.computed ??= {}
  for (const [rowId, results] of Object.entries<any>(res?.propertyResultCache ?? {})) {
    const row = (rm.computed[rowId] ??= {})
    for (const [key, result] of Object.entries(results)) if (/:[12]$/.test(key)) row[key.slice(0, -2)] = result
  }
}

// Formula / rollup results of one row. A query can't be limited to a page id, so narrow it down by the row's unique
// ID column, or else its title, and use the results only if the row is among the ones that come back
async function fillRowComputed(rm: any, id: string) {
  const row: any = block(rm, id)
  if (row?.parent_table !== 'collection') return
  const collection: any = getBlockValue(rm.collection[row.parent_id])
  const schema: Record<string, any> = collection?.schema ?? {}
  const computed = Object.keys(schema).filter(p => isComputed(schema[p]))
  if (!computed.length) return
  const plain = (p?: string) => (p ? (row.properties?.[p] ?? []).map((t: any) => t[0]).join('') : '')
  const idColumn = Object.keys(schema).find(p => schema[p].type === 'auto_increment_id')
  const number = plain(idColumn)
  const title = plain('title')
  const exact = (operator: string, value: unknown) => ({ operator, value: { type: 'exact', value } })
  const filter = /^\d+$/.test(number)
    ? { property: idColumn, filter: exact('number_equals', Number(number)) }
    : { property: 'title', filter: title ? exact('string_is', title) : { operator: 'is_empty' } }
  try {
    const db: any = getBlockValue((await fetchRecords('block', [collection.parent_id]))[collection.parent_id] as any)
    const viewId = db?.view_ids?.[0]
    if (!viewId) return
    const view = { type: 'table', query2: { filter: { operator: 'and', filters: [filter] } } }
    await queryRows(rm, row.parent_id, viewId, view, computed, { limit: 100, spaceId: row.space_id })
  } catch {
    // The rest of the page is still worth showing; these columns are listed as missing
  }
}

// Every value inside the computed results, with lists opened up
const computedValues = (rm: any): any[] => {
  const open = (v: any): any[] => (v?.type === 'array' ? (v.values ?? []).flatMap(open) : [v])
  return Object.values<any>(rm.computed ?? {}).flatMap(row => Object.values(row)).flatMap(open)
}

// Only what the title and properties need: the page's own record, the database's columns, and the names shown in them
async function loadHead(id: string) {
  const rm: any = { block: await fetchRecords('block', [id]), collection: {}, collection_view: {}, notion_user: {} }
  const b: any = block(rm, id)
  if (!b) throw new Error('ページが見つかりません（権限がないか、IDが違う可能性があります）')
  if (isCollectionView(b)) throw new Error('データベース自体には properties_only を使えません。行の一覧は notion_query_db で読んでください。')
  if (b.space_id) knownSpaceIds.add(b.space_id)
  if (b.parent_table === 'collection') {
    rm.collection = await fetchRecords('collection', [b.parent_id])
    if (!getBlockValue(rm.collection[b.parent_id])) throw new Error('データベースの列の定義を読めませんでした。properties_only を外して読んでください。')
  }
  await fillRowComputed(rm, id)
  await fillUsers(rm)
  await fillRelationTitles(rm)
  return rm
}

// Files uploaded to Notion open only through a signed URL, so ask for those of this page's own file blocks.
// notion-client sends the request only when some of them are uploaded files (external URLs need no signing)
async function signFileUrls(rm: any, pageId: string) {
  const ids = [...pageBlockIds(rm, pageId)].filter(id => FILE_TYPES.has((block(rm, id) as any)?.type))
  rm.signed_urls ??= {}
  if (ids.length) await notion.addSignedUrls({ recordMap: rm, contentBlockIds: ids })
}

// getPage takes the first 100 blocks from loadPageChunk, which also carries their comment threads, and fetches
// the rest with getBlocks, which keeps only the blocks. So threads on later blocks, and comments a thread lists
// but the chunk didn't include, are fetched here
async function fillComments(rm: any, pageId: string) {
  rm.discussion ??= {}
  rm.comment ??= {}
  const threadIds = new Set<string>()
  for (const id of pageBlockIds(rm, pageId)) {
    for (const d of (block(rm, id) as any)?.discussions ?? []) if (!getBlockValue(rm.discussion[d])) threadIds.add(d)
  }
  Object.assign(rm.discussion, await fetchRecords('discussion', [...threadIds]))
  const commentIds = new Set<string>()
  for (const rec of Object.values<any>(rm.discussion)) {
    for (const c of (getBlockValue(rec) as any)?.comments ?? []) if (!getBlockValue(rm.comment[c])) commentIds.add(c)
  }
  Object.assign(rm.comment, await fetchRecords('comment', [...commentIds]))
}

// Records of any table by id, as getBlocks does for blocks. Unreadable ones are left out
async function fetchRecords(table: string, ids: string[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {}
  for (let i = 0; i < ids.length; i += 100) {
    try {
      const res: any = await notion.fetch({
        endpoint: 'syncRecordValuesMain',
        body: { requests: ids.slice(i, i + 100).map(id => ({ table, id, version: -1 })) },
      })
      Object.assign(out, res?.recordMap?.[table])
    } catch {
      // Comments are extra; a failure here shouldn't fail reading the page
    }
  }
  return out
}

// Make sure the DB rows among search results have their properties and their database's columns. The rows are re-read only
// when the response has no more than their title, and the columns once per database
async function fillSearchRows(rm: any, ids: string[]) {
  for (const key of ['block', 'collection']) rm[key] ??= {}
  const rows = () => ids.map(id => getBlockValue(rm.block[id]) as any).filter(b => b?.parent_table === 'collection')
  const bare = rows().filter(b => Object.keys(b.properties ?? {}).every(k => k === 'title')).map(b => b.id)
  if (bare.length) Object.assign(rm.block, await fetchRecords('block', bare))
  const unknown = [...new Set<string>(rows().map(b => b.parent_id))].filter(id => !getBlockValue<any>(rm.collection[id])?.schema)
  if (unknown.length) Object.assign(rm.collection, await fetchRecords('collection', unknown))
}

// Load titles of related pages so relation cells show names instead of ids
async function fillRelationTitles(rm: any) {
  const ids = new Set<string>()
  for (const rec of Object.values<any>(rm.block)) {
    for (const prop of Object.values<any>(getBlockValue(rec)?.properties ?? {})) {
      for (const [, decos] of prop ?? []) for (const d of decos ?? []) if (d?.[0] === 'p') ids.add(d[1])
    }
  }
  for (const v of computedValues(rm)) {
    if (v?.type === 'block' && v.value?.id) ids.add(v.value.id)
    if (v?.type === 'text' && Array.isArray(v.value)) for (const [, decos] of v.value) for (const d of decos ?? []) if (d?.[0] === 'p') ids.add(d[1])
  }
  const missing = [...ids].filter(id => !getBlockValue(rm.block[id]))
  for (let i = 0; i < missing.length; i += 100) {
    try {
      const res: any = await notion.getBlocks(missing.slice(i, i + 100))
      rm.block = { ...rm.block, ...res?.recordMap?.block }
    } catch {
      // Pages the account can't read stay as ids
    }
  }
}

// Resolve @user mentions / person properties that the page payload didn't include
async function fillUsers(rm: any) {
  const ids = new Set<string>()
  const scan = (v: unknown): void => {
    if (!Array.isArray(v)) return
    if (v[0] === 'u' && typeof v[1] === 'string') ids.add(v[1])
    else v.forEach(scan)
  }
  for (const rec of Object.values<any>(rm.block)) scan(Object.values(getBlockValue(rec)?.properties ?? {}))
  // "Created by" / "Last edited by" columns, and person columns defaulting to the creator, read the row block's own
  // fields, so load those users too
  const schemas = Object.values<any>(rm.collection ?? {}).flatMap(r => Object.values<any>((getBlockValue(r) as any)?.schema ?? {}))
  const types = new Set(schemas.map(s => s.type))
  const creators = types.has('created_by') || schemas.some(s => s.type === 'person' && s.default === 'created_by')
  for (const rec of Object.values<any>(rm.block)) {
    const b: any = getBlockValue(rec)
    if (b?.parent_table !== 'collection') continue
    if (creators && b.created_by_table === 'notion_user' && b.created_by_id) ids.add(b.created_by_id)
    if (types.has('last_edited_by') && b.last_edited_by_table === 'notion_user' && b.last_edited_by_id) ids.add(b.last_edited_by_id)
  }
  for (const v of computedValues(rm)) {
    if (v?.type === 'person' && v.value?.id) ids.add(v.value.id)
    if (v?.type === 'text') scan(v.value)
  }
  // Comment authors and @mentions inside comments
  for (const rec of Object.values<any>(rm.comment ?? {})) {
    const c: any = getBlockValue(rec)
    if (c?.created_by_table === 'notion_user' && c.created_by_id) ids.add(c.created_by_id)
    scan(c?.text)
  }
  const missing = [...ids].filter(uid => !getBlockValue(rm.notion_user[uid]))
  if (!missing.length) return
  try {
    const res: any = await notion.getUsers(missing)
    res?.results?.forEach((r: any, i: number) => {
      if (r?.value) rm.notion_user[missing[i]] = r
    })
  } catch {
    // Guests may not be allowed to read other users; fall back to ids
  }
}

async function listSpaces(): Promise<Array<{ id: string; name: string }>> {
  const res: any = await notion.fetch({ endpoint: 'getSpaces', body: {} })
  const out = new Map<string, string>()
  for (const user of Object.values<any>(res ?? {})) {
    for (const [id, rec] of Object.entries<any>(user?.space ?? {})) {
      const v = rec?.value?.value ?? rec?.value
      out.set(id, v?.name ?? id)
    }
  }
  return [...out].map(([id, name]) => ({ id, name }))
}

const listSpaceIds = async () => [...new Set([...(await listSpaces()).map(s => s.id), ...knownSpaceIds])]

await server.connect(new StdioServerTransport())
