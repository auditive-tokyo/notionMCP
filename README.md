# notion-mcp-local

English | [日本語](docs/README.ja.md)

An unofficial local MCP server that lets an AI read and write Notion through your own browser login (the `token_v2` cookie). It uses the private API behind Notion's web app, not the official API (`api.notion.com`).

**Tool descriptions and output are in Japanese.**

## Why

- **No integration to set up.** It works with the pages your login can already open, including workspaces you joined as a guest
- **Edits are recorded under your name.** With a shared integration it's hard to tell who posted what. Here each person uses their own login, so pages, edits and comments show who made them

> [!NOTE]
> - **It uses a private API.** It may change without notice
> - **The token is as powerful as your login.** `token_v2` has no scopes and gives full access to your account. Keep it only in your local config, and never share or commit it
> - **What it sends.** Your cookie is sent only to Notion. Requests carry the same kind of headers as the web app, including a Chrome User-Agent

It is meant for everyday work on individual pages. There is no bulk export or crawling.

## What it does

Reads pages and databases as Markdown, and writes Markdown back. Writing is available only when you turn it on.

### Reading (always available)

| Tool | What it does |
| --- | --- |
| `notion_get_page` | Reads a page or database by URL or ID and returns Markdown. A `?v=` in the URL selects that view's columns and order. `block_ids: true` adds a list of block IDs; `properties_only: true` returns only the title and properties |
| `notion_search` | Keyword search. Database rows come with their ID, status / select values, and checked checkboxes |
| `notion_query_db` | Lists a database's rows by keyword, filters, sort order and columns, whatever its saved views filter out |
| `notion_list_spaces` | Lists the workspaces you belong to |
| `notion_get_file` | Gets an image or file uploaded to a page. PNG, JPEG, GIF, and WebP come back as images the AI can see; SVG (draw.io diagrams, etc.), PDF, and others are saved to a temporary folder and the path is returned |
| `notion_inspect` | For troubleshooting. Returns the record structure, database column types and settings, etc. as JSON (no page text) |

Mentions are written the same way they are read: `@[title](notion:PAGE_ID)`, `@[name](user:USER_ID)`, `@[2026-12-31](date)`.

Reading covers headings, lists, to-dos, toggles, callouts, code, tables, synced blocks, child pages, mentions and comments (threads, and whether each is resolved). Databases become tables, with the choices of select-type columns listed.

### Writing (only with `NOTION_ALLOW_WRITE=1`)

| Tool | What it does |
| --- | --- |
| `notion_create_db_row` | Creates a database row (title, properties, body) |
| `notion_update_db_row` | Updates a row's title or properties. Also renames a plain page (title only) |
| `notion_create_page` | Creates a child page (not a database row) under a page, with a title and body |
| `notion_append_blocks` | Adds Markdown to a page (at the end, or after a given block) |
| `notion_replace_text` | Replaces a piece of text inside a block. The block's other formatting, mentions, and comments stay |
| `notion_replace_blocks` | Replaces consecutive blocks with Markdown |
| `notion_delete_blocks` | Deletes blocks (restorable from page history) |
| `notion_delete_page` | Moves a page or database row to the trash |
| `notion_restore_page` | Restores a page or database row from the trash |
| `notion_move_page` | Moves a page or database row under another page, or a page into a database |
| `notion_add_comment` | Comments on a page, replies, or comments on selected text |
| `notion_resolve_comment` | Resolves a comment thread |
| `notion_delete_comment` | Deletes one of your own comments |
| `notion_update_table_cell` | Updates one table cell |
| `notion_add_table_row` | Adds a table row |

Writes are allowed only in the workspaces you list in `NOTION_WRITE_SPACE_IDS`. There is no permanent delete, no emptying the trash, and no changing sharing or permissions.

### Not yet supported

- Images, toggles, callouts, bookmarks and embeds (they can be read, but not created)
- Moving rows between databases, and moving databases themselves
- Adding database columns or select options, and writing file properties
- Editing comments

## Setup

Tested with Node.js 24.

### 1. Build

```sh
git clone https://github.com/auditive-tokyo/notionMCP.git
cd notionMCP
npm ci
npm run build
```

### 2. Get your token

1. Log in to Notion in your browser
2. Open the developer tools, then Application (Storage in Firefox) → Cookies → `https://www.notion.so` (or `app.notion.com`)
3. Copy the value of `token_v2`
4. If you are logged in to more than one account, also copy `notion_user_id`

`token_v2` stops working when you log out. Get it again if the server stops working.

### 3. Register it with your MCP client

For Claude Code, add this to your project's `.mcp.json`, with the path changed to match yours:

```json
{
  "mcpServers": {
    "notion": {
      "command": "node",
      "args": ["/path/to/notionMCP/dist/index.js"],
      "env": {
        "NOTION_TOKEN_V2": "<your token_v2>"
      }
    }
  }
}
```

Once the token is in `.mcp.json`, don't commit that file.

### 4. Turn on writing (optional)

Run it read-only first and use `notion_list_spaces` to find the ID of the workspace you want to write to. Then add these to `env`:

```json
"NOTION_ALLOW_WRITE": "1",
"NOTION_WRITE_SPACE_IDS": "<workspace ID; comma-separated for more than one>",
"NOTION_ACTIVE_USER": "<your notion_user_id>"
```

## Environment variables

| Variable | Meaning |
| --- | --- |
| `NOTION_TOKEN_V2` | The `token_v2` cookie. Required |
| `NOTION_ACTIVE_USER` | The `notion_user_id` cookie. Used when you are logged in to several accounts, and when writing |
| `NOTION_SPACE_IDS` | Workspace IDs always included in search (comma-separated). Workspaces you joined as a guest aren't searched until you read one of their pages, so list them here |
| `NOTION_ALLOW_WRITE` | `1` turns on the write tools |
| `NOTION_WRITE_SPACE_IDS` | Workspace IDs where writing is allowed (comma-separated). Empty means writing is allowed nowhere |
| `NOTION_API_BASE_URL` | Base URL of the unofficial API. Defaults to `https://app.notion.com/api/v3` |
| `NOTION_USER_AGENT` | User-Agent to send. Defaults to Chrome on macOS |
| `NOTION_CLIENT_VERSION` | `notion-client-version` sent with writes. Defaults to the version read from the login page |
| `NOTION_TIME_ZONE` | Time zone for dates written with a time but no zone, and for day boundaries in date filters (e.g. `Asia/Tokyo`). Defaults to this machine's time zone |

## Development

```sh
npm run build   # outputs to dist/
```

After building, reconnect the server in your MCP client (`/mcp` in Claude Code). Notes on how it works and the pitfalls so far are in [CLAUDE.md](CLAUDE.md) (in Japanese).

## Acknowledgements

Talks to the unofficial API through [`notion-client`](https://github.com/NotionX/react-notion-x) (react-notion-x).

## License

[MIT](LICENSE)

Notion is a trademark of Notion Labs, Inc. This project is not affiliated with, endorsed by, or supported by Notion Labs, Inc.
