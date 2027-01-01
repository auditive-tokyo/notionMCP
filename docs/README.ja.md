# notion-mcp-local

[English](../README.md) | 日本語

Notion を、自分のブラウザのログイン（Cookie の `token_v2`）で AI に読み書きさせる、手元で動かす非公式の MCP サーバーです。公式 API（`api.notion.com`）ではなく、Notion の Web アプリが使っている非公開 API を使います。

## 特長

- **インテグレーションの準備がいらない。** 自分のログインで開けるページなら、ゲストとして参加しているワークスペースでも使えます
- **誰が書いたかが残る。** チームで1つのインテグレーションを共有すると、誰が投稿したのかが分かりにくくなります。この MCP は一人ひとりが自分のログインで使うので、ページの作成・編集・コメントに本人の名前が残ります

> [!NOTE]
> - **非公開 API を使っています。** 予告なく変わる可能性があります
> - **トークンはログインと同じ強さです。** `token_v2` には権限の範囲がなく、アカウントのすべてを操作できます。手元の設定ファイルにだけ置き、共有したり git に入れたりしないでください
> - **送るもの。** Cookie は Notion にだけ送ります。リクエストには、Web アプリと同じようなヘッダー（Chrome の User-Agent を含む）を付けます

ページを1つずつ扱う、ふだんの作業のためのものです。まとめて書き出したり、巡回して集めたりする機能はありません。

## できること

ページや DB を Markdown で読み、Markdown で書き込めます。書き込みは、設定でオンにしたときだけ使えます。

### 読み取り（常に使える）

| ツール | 内容 |
| --- | --- |
| `notion_get_page` | URL か ID でページ・DB を読み、Markdown で返す。URL に `?v=` があればそのビューの列と並びで読む。`block_ids: true` で、ブロックの ID の一覧も付ける。`properties_only: true` なら、タイトルとプロパティだけを返す |
| `notion_search` | キーワードで検索する。データベースの行には、ID・ステータス・select の値と、チェックの入った checkbox の列も付く |
| `notion_query_db` | DB の行を、キーワード・条件・並び順・列を指定して一覧する。保存されたビューの絞り込みに関係なく探せる |
| `notion_list_spaces` | 参加しているワークスペースの一覧 |
| `notion_get_file` | ページに貼られた画像やファイルを取得する。PNG・JPEG・GIF・WebP は AI が見られる画像として返し、SVG（draw.io の図など）・PDF・そのほかは一時フォルダに保存してパスを返す |
| `notion_inspect` | 読めないときの調査用。レコードの構造・DB の列の型と設定などを JSON で返す（本文は返さない） |

メンションは、読み取りで出る形と同じ書き方で書けます: `@[タイトル](notion:ページID)`・`@[名前](user:ユーザーID)`・`@[2026-12-31](date)`

読み取りで出るもの: 見出し・リスト・ToDo・トグル・コールアウト・コード・表・同期ブロック・子ページ・メンション・コメント（スレッドと解決済みかどうか）。DB は表になり、select などの選択肢の一覧も付きます。

### 書き込み（`NOTION_ALLOW_WRITE=1` のときだけ）

| ツール | 内容 |
| --- | --- |
| `notion_create_db_row` | DB に行を作る（タイトル・プロパティ・本文） |
| `notion_update_db_row` | DB の行のタイトルやプロパティを書き換える。普通のページの改名（タイトルだけ）もできる |
| `notion_create_page` | ページの下に子ページ（DB の行ではないページ）を作る（タイトルと本文） |
| `notion_append_blocks` | 本文に Markdown を足す（末尾か、指定したブロックの直後） |
| `notion_replace_text` | ブロックの中の文字列を書き換える。ほかの書式・メンション・コメントは残る |
| `notion_replace_blocks` | 本文の連続したブロックを、Markdown で置き換える |
| `notion_delete_blocks` | 本文のブロックを消す（ページの履歴から戻せる） |
| `notion_delete_page` | ページや DB の行をゴミ箱に移す |
| `notion_restore_page` | ページや DB の行をゴミ箱から戻す |
| `notion_move_page` | ページや DB の行を別のページの下へ、またはページを DB へ移す |
| `notion_add_comment` | コメントする（ページ・返信・文字を選んで） |
| `notion_resolve_comment` | コメントのスレッドを解決済みにする |
| `notion_delete_comment` | 自分のコメントを消す |
| `notion_update_table_cell` | 表のセルを1つ書き換える |
| `notion_add_table_row` | 表に行を足す |

書き込みは、設定で許したワークスペース（`NOTION_WRITE_SPACE_IDS`）の中だけです。完全な削除やゴミ箱を空にする操作、共有設定や権限の変更はありません。

### まだできないこと

- 画像・トグル・コールアウト・ブックマーク・埋め込みを作る（読むことはできます）
- 別の DB への行の移動と、DB そのものの移動
- DB の列や選択肢の追加と、ファイルの列への書き込み
- コメントの編集

## 使い方

Node.js 24 で動かしています。

### 1. ビルド

```sh
git clone https://github.com/auditive-tokyo/notionMCP.git
cd notionMCP
npm ci
npm run build
```

### 2. トークンを取る

1. ブラウザで Notion にログインする
2. 開発者ツールを開き、Application（Firefox は Storage）→ Cookies → `https://www.notion.so`（または `app.notion.com`）を選ぶ
3. `token_v2` の値をコピーする
4. ログインしているアカウントが複数あるときは、`notion_user_id` の値もコピーする

`token_v2` はログアウトすると使えなくなります。動かなくなったら取り直してください。

### 3. MCP クライアントに登録する

Claude Code なら、プロジェクトの `.mcp.json` にこう書きます。パスは自分の環境に合わせてください。

```json
{
  "mcpServers": {
    "notion": {
      "command": "node",
      "args": ["/path/to/notionMCP/dist/index.js"],
      "env": {
        "NOTION_TOKEN_V2": "（token_v2 の値）"
      }
    }
  }
}
```

`.mcp.json` にトークンを書いたら、git に入れないでください。

### 4. 書き込みをオンにする（任意）

まず読み取りだけで動かし、`notion_list_spaces` で書き込みたいワークスペースの ID を調べます。それを `env` に足します。

```json
"NOTION_ALLOW_WRITE": "1",
"NOTION_WRITE_SPACE_IDS": "（ワークスペースの ID。複数ならカンマ区切り）",
"NOTION_ACTIVE_USER": "（notion_user_id の値）"
```

## 環境変数

| 変数 | 内容 |
| --- | --- |
| `NOTION_TOKEN_V2` | Cookie の `token_v2`。必須 |
| `NOTION_ACTIVE_USER` | Cookie の `notion_user_id`。複数のアカウントでログインしているときと、書き込むときに使う |
| `NOTION_SPACE_IDS` | 検索の対象に必ず入れるワークスペースの ID（カンマ区切り）。ゲスト参加のワークスペースは、一度そこのページを読むまで検索の対象に入らないため |
| `NOTION_ALLOW_WRITE` | `1` で書き込みのツールを使えるようにする |
| `NOTION_WRITE_SPACE_IDS` | 書き込みを許すワークスペースの ID（カンマ区切り）。空なら、どこにも書き込めない |
| `NOTION_API_BASE_URL` | 非公開 API のベース URL。既定は `https://app.notion.com/api/v3` |
| `NOTION_USER_AGENT` | 送る User-Agent。既定は Mac の Chrome |
| `NOTION_CLIENT_VERSION` | 書き込みに付ける `notion-client-version`。既定はログインページから読む |
| `NOTION_TIME_ZONE` | 時刻つきの日付をタイムゾーンなしで書いたときに付けるタイムゾーン（例: `Asia/Tokyo`）。日付で絞り込むときの日の区切りにも使う。既定はこのマシンのタイムゾーン |

## 開発

```sh
npm run build   # dist/ に出力
```

ビルドしたあとは、MCP クライアントでサーバーを再接続してください（Claude Code なら `/mcp`）。仕組みや、これまでにはまったところは [CLAUDE.md](../CLAUDE.md) にあります。

## 謝辞

非公開 API との通信には [`notion-client`](https://github.com/NotionX/react-notion-x)（react-notion-x）を使っています。

## ライセンス

[MIT](../LICENSE)

Notion は Notion Labs, Inc. の商標です。このプロジェクトは Notion Labs, Inc. とは関係がなく、承認や支援も受けていません。
