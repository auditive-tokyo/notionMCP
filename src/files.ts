// Downloads files uploaded to Notion with the browser session. Images come from the image proxy with the login
// cookie; other files need the file server's own cookie (file_token) too. Cookies go only to Notion's own hosts
import { API_BASE_URL, browserHeaders } from './write.js'

const ORIGIN = new URL(API_BASE_URL).origin
const MAX_BYTES = 20 * 1024 * 1024

// Hosts that may receive the cookie. Redirects elsewhere (storage, CDN) are followed without it
const COOKIE_HOSTS = new Set([new URL(ORIGIN).host, 'app.notion.com', 'www.notion.so', 'file.notion.com', 'file.notion.so'])

export type Downloaded = { data: Buffer; mime: string }

type Jar = Map<string, string>

const canSendCookie = (u: URL) => u.protocol === 'https:' && COOKIE_HOSTS.has(u.host)

// Keeps the cookies a Notion host sets, and returns their names
function keepCookies(res: Response, jar: Jar): string[] {
  const set: string[] = []
  for (const c of res.headers.getSetCookie()) {
    const [, name, value] = c.match(/^\s*([^=;\s]+)=([^;]*)/) ?? []
    // The session itself stays as configured
    if (!name || !value || name === 'token_v2') continue
    jar.set(name, value)
    set.push(name)
  }
  return set
}

const cookieHeader = (jar: Jar) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ')

// Only host, status, type and cookie names: the trail is shown to the user and must hold no secrets
const step = (where: string, res: Response, set: string[]) =>
  `${where} → ${res.status} ${res.headers.get('content-type') ?? ''}${set.length ? `（Cookie: ${set.join(', ')}）` : ''}`.trim()

// Follows redirects by hand, to decide for each hop whether the cookie goes along and to keep cookies set on the way
async function get(url: string, jar: Jar, trail: string[]): Promise<Response> {
  let u = new URL(url)
  for (let hop = 0; hop < 6; hop++) {
    if (u.protocol !== 'https:') throw new Error(`https ではない URL へ転送されました: ${u.host}`)
    const headers: Record<string, string> = {
      'User-Agent': browserHeaders['User-Agent'],
      'Accept-Language': browserHeaders['Accept-Language'],
      Accept: '*/*',
    }
    const trusted = canSendCookie(u)
    if (trusted) {
      headers.Referer = `${ORIGIN}/`
      headers.Cookie = cookieHeader(jar)
    }
    const res = await fetch(u, { headers, redirect: 'manual', signal: AbortSignal.timeout(60_000) })
    trail.push(step(`${u.host}${u.pathname.split('/').slice(0, 2).join('/')}`, res, trusted ? keepCookies(res, jar) : []))
    const location = res.headers.get('location')
    if (res.status < 300 || res.status >= 400 || !location) return res
    await res.body?.cancel()
    u = new URL(location, u)
  }
  throw new Error('転送が多すぎます')
}

async function read(res: Response): Promise<Buffer> {
  const tooBig = () => new Error(`ファイルが大きすぎます（上限 ${MAX_BYTES / 1024 / 1024}MB）。ブラウザで開いてください。`)
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) {
    await res.body?.cancel()
    throw tooBig()
  }
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += c.length) > MAX_BYTES) throw tooBig()
    chunks.push(c)
  }
  return Buffer.concat(chunks)
}

// The file server wants file_token, which Notion sets on the answer to getTasks. An empty list asks for nothing else
async function addFileToken(jar: Jar, trail: string[]) {
  if (!canSendCookie(new URL(API_BASE_URL))) return
  const res = await fetch(`${API_BASE_URL}/getTasks`, {
    method: 'POST',
    headers: {
      ...browserHeaders,
      'Content-Type': 'application/json',
      Cookie: cookieHeader(jar),
      ...(process.env.NOTION_ACTIVE_USER && { 'x-notion-active-user-header': process.env.NOTION_ACTIVE_USER }),
    },
    body: JSON.stringify({ taskIds: [] }),
    redirect: 'manual',
    signal: AbortSignal.timeout(60_000),
  })
  trail.push(step('getTasks', res, keepCookies(res, jar)))
  await res.body?.cancel()
}

export async function downloadFile(file: {
  signedUrl: string
  source: string
  blockId: string
  spaceId?: string
  isImage: boolean
  isHtml: boolean
}): Promise<Downloaded> {
  const activeUser = process.env.NOTION_ACTIVE_USER
  const jar: Jar = new Map()
  if (process.env.NOTION_TOKEN_V2) jar.set('token_v2', process.env.NOTION_TOKEN_V2)
  if (activeUser) jar.set('notion_user_id', activeUser)
  const trail: string[] = []
  // undefined when the answer is an error or an HTML page (login, access denied) instead of the file
  const fetchFile = async (url: string): Promise<Downloaded | undefined> => {
    const res = await get(url, jar, trail)
    const mime = (res.headers.get('content-type') ?? 'application/octet-stream').split(';')[0].trim().toLowerCase()
    if (res.ok && (file.isHtml || mime !== 'text/html')) return { data: await read(res), mime }
    await res.body?.cancel()
    return undefined
  }
  if (file.isImage) {
    const q = new URLSearchParams({ table: 'block', id: file.blockId, cache: 'v2' })
    if (file.spaceId) q.set('spaceId', file.spaceId)
    if (activeUser) q.set('userId', activeUser)
    const got = await fetchFile(`${ORIGIN}/image/${encodeURIComponent(file.source)}?${q}`)
    if (got) return got
  }
  await addFileToken(jar, trail)
  const got = await fetchFile(file.signedUrl)
  if (got) return got
  throw new Error(`ファイルを取得できませんでした。試した結果:\n${trail.map(t => `- ${t}`).join('\n')}`)
}
