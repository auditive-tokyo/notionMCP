# notion-mcp-local

Notion をブラウザのログインセッション（`token_v2` Cookie）で読み書きする、ローカル実行の MCP サーバー。公式 API（`api.notion.com`）ではなく、Web アプリが使う非公開 API（`app.notion.com/api/v3`）を `notion-client` 経由で叩く。

## 現状

**読み取りはひと通り問題なく動く。** ゲスト参加のワークスペースの実データで確認済み。

- 通常ページ: 見出し・リスト・ToDo・トグル・コールアウト・コード・表・同期ブロック・子ページリンク・メンションを Markdown に変換
  - ページのメンション（とページを指すリレーションの値）は `@[タイトル](notion:ID)`。普通のリンクは `[文字](URL)` で、`@` の有無で区別できる。人は `@[名前](user:ID)`、日付は `@[2026-12-31](date)`。書き込みも同じ形を読むので、読んだ文をそのまま書き戻せる。タイトルと、人・日付の列だけは `@名前`・`2026-12-31` と短く出す
  - 表のセル内の改行は `<br>`
- データベース: フルページ（`collection_view_page`）と、埋め込みを全画面で開いたもの（`collection_view`）の両方
- グループ分けされたビュー（table_groups / board_columns / timeline_groups）: グループを外して1本の一覧として取得する
- URL の `?v=` で指定されたビューを使い、列もそのビューの表示列・順番に合わせる
- DB を直接開いたときは、select / multi_select / status の選択肢一覧を表の前に出す（status はグループ別）。埋め込み DB には出さない
- 担当者などのユーザー名、リレーション先のタイトルは後から追加取得して名前で表示
- 黙って欠けないようにしたもの:
  - トグル見出しは `## ▶ 見出し` の形で、中のブロックも続けて出す
  - 日付は時刻があれば `2026-12-17 10:00` の形で、タイムゾーンがあれば `（Asia/Tokyo）` を付ける
  - 作成日時・作成者・更新日時・更新者の列は、値が `properties` ではなく行のブロック本体（`created_time` など）にあるので、そこから出す
  - 人の列で「既定値: 作成者」にしたもの（列の設定が `"default": "created_by"`）は、誰かを選ぶまで値が入らず、Web アプリは作成者を表示している。こちらも値が無ければ作成者を出す
  - 数式・ロールアップの値はレコードに入っていない（Web アプリはブラウザで計算している）。サーバーも並び替えや集計のために計算していて、`queryCollection` の中で使った列に限り、返す行の結果を応答の `propertyResultCache`（行 ID → `列の ID:種類` → `{ type, value }`。種類は 1 が数式、2 がロールアップの集計）に付ける（2026-12-31 に確認）。そこで `queryRows` が、表に出す数式・ロールアップの列ごとに集計（`not_empty`）を1つ足す。絞り込みや並び替えに使うと行や順番が変わりうるので、集計にしている。400 か 5xx なら集計なしで読み直す
  - 行のページでは `fillRowComputed` が、ID の列（無ければタイトル）で絞った `queryCollection` を1回出す（ページ ID では絞れない）。数式の列が無い DB ではリクエストは増えない
  - 実データで確認したのは数値の数式だけ（一覧・行のページとも。行を更新した直後も新しい値が返る）。ロールアップと、数値以外（文字・日付・人・リスト）の数式は、Web アプリのコードから形を読み取って実装したもので、実データでは未確認。「元の値をそのまま表示」のロールアップは値が付かない可能性がある
  - 値が返らなかった列や知らない形の値は、空に見せず「値を取得できなかった列」として列の名前を出す。数式の式は列の定義（`formula2.code`）に入っているので `notion_inspect` で出す。ボタンは出さない
  - DB の表は 10 列まで。超えた列の名前は表の下に出す
  - 画像は `![キャプション](URL)`、動画・ファイル・PDF・音声は `[file: ファイル名](URL)` で出す。Notion にアップロードされたファイルは、`loadPage` の最後に `signFileUrls` で本文のファイルのブロックだけ署名つきの URL（`file.notion.com/f/f/…?expirationTimestamp=…&signature=…`、期限は翌日の朝ごろ）にする。外部の URL だけならリクエストは出ない。**署名つきでも Cookie なしでは 403 で、ログインしているブラウザでしか開けない**（署名なしは 400）。AI が見るときは `notion_get_file` を使う
  - ほかのサービスのリンクのプレビュー（`external_object_instance`。Figma など）は `[埋め込み: ドメイン](URL)` で出す（URL は `format.original_url`）。対応していないブロックは、黙って落とさず `[未対応のブロック: 型]` と出す
  - 総件数（`collection_group_results.total`）はまず返ってこないので、`loadPage` は `row_limit` より 1 行多く取り、取れたら「続きがあります」と出す
- 検索: ゲスト参加のワークスペースは `getSpaces` に出ないので、一度読んだページの `space_id` を覚えて検索対象に加える
  - DB の行には `rowSummary` が ID・status・select の値と、チェックの入った checkbox の列を付ける。`fillSearchRows` が、応答にタイトルしか無い行を読み直し、列の定義が無い DB は DB ごとに1回だけ読む。列の定義を読めなければ「列の値を取得できませんでした」と出す（2026-12-31 に、検索に出た行の値が `notion_query_db` の値と一致することを確認）
- コメント: ページの末尾に「コメント」の節を付け、スレッドごとに対象（ページ全体か、コメントを付けた文字列）・解決済みかどうか・スレッドの ID・書いた人・日時（JST）・本文を出す。コメントの改行は保ち、2行目以降を字下げする（コメントを付けた文字列は、ブロックの文字に付く `["m", スレッドID]` の印で探す）
  - **`notion-client` の `getPage` は、最初の100ブロックだけを `loadPageChunk` で取り、そこにはスレッドとコメントも入る。残りのブロックは `getBlocks` で取るが、こちらはブロックしか残さない。** そのため、長いページの後半のブロックに付いたスレッドが落ちていた。今は読み込んだあとに、本文のブロックの `discussions` にあるスレッドと、スレッドの `comments` にあるコメントのうち、足りないものを `syncRecordValuesMain` で取りに行く（`fillComments`）
  - この取りに行く処理で、解決済みのスレッドも出るようになった（ブロックの `discussions` に残っているため）
  - リンク先など、一緒に読み込まれた別のページのスレッドも返ってくるので、このページとその本文のブロックに付いたものだけを出す
  - 表示されないときは `notion_inspect` の `commentKeys` でレコードのキー名を見る

**書き込みも動く。** 下の書き込み用ツールは、どれもテスト用のページと DB に実際に書き込み、ブラウザでの表示と、その後の手での編集まで確かめてある。multi_select（複数の値）・relation・checkbox の値も、書き込みと取り消しを実データで確認済み（2026-12-31）。双方向の relation は、片側に書けば相手側にも反映される。

制限:

- DB の総件数（`collection_group_results.total`）が返ってこないので「全○件」が出ない（切れていること自体は分かる。上の「続きがあります」）
- 検索は、そのワークスペースのページを一度 `notion_get_page` で読むか `NOTION_SPACE_IDS` を設定しないと、ゲスト参加先が対象にならない
- person を名前で指定できるのは、読み込んだ範囲に出てくるユーザーだけ（作成は DB の既定のビューの先頭 100 行、更新はその行。URL の `?v=` は効かない）。ほかの人はユーザー ID で指定する。ID は、その人が入っている行を `notion_inspect` で開くと `users` に出る

## 構成

| ファイル        | 役割                                                                                                                  |
| --------------- | --------------------------------------------------------------------------------------------------------------------- |
| `src/index.ts`  | MCP サーバー本体。ツール定義、ページ／DB の取得（`loadPage`）、ユーザー名・リレーションの補完、検索、書き込み用ツール |
| `src/render.ts` | Notion の recordMap → Markdown 変換。DB はビューの表示列で表にする                                                    |
| `src/query.ts`  | `notion_query_db` の条件・並び順を、Notion の `queryCollection` の形に変換する |
| `src/files.ts`  | `notion_get_file` のダウンロード。Cookie を送るホストの制限と、取り方の候補 |
| `src/write.ts`  | 書き込み。トランザクションの送信、プロパティ値の変換、Markdown → ブロックの変換（`render.ts` の逆）                   |

読み取り用ツール（常に登録、`readOnlyHint: true`）:

| ツール               | 内容                                                                                                                                                                           |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `notion_get_page`    | URL か ID でページ／DB を取得し Markdown で返す。`row_limit` で DB の行数上限。`properties_only` でタイトルとプロパティだけ（本文・コメント・ファイルの署名のリクエストを出さない）                                                                                                  |
| `notion_search`      | キーワード検索                                                                                                                                                                 |
| `notion_query_db`    | DB の行を、キーワード（`query`）・条件（`filter`・`match`）・並び順・列を指定して一覧する。続きは `offset`。保存されたビューの絞り込みは使わない |
| `notion_get_file`    | ページの画像・ファイルのブロックを取得する。`file` には `notion_get_page` が出した URL（`id=` がブロックの ID）かブロックの ID。PNG・JPEG・GIF・WebP は画像として返し、ほかの種類と大きい画像は一時フォルダに保存してパスを返す（20MB まで） |
| `notion_list_spaces` | アクセスできるワークスペースの一覧（ゲスト参加先は、読んだページから判明した分だけ）                                                                                           |
| `notion_inspect`     | 診断用。ページを取得したときのレコード構造（ブロックの型・キー名・件数・ビューごとの結果キー・取得エラー・DB の列の名前と型と設定（`settings`。選択肢は除く）、保存されたビューの絞り込みと並び順（`views`）と数式の式（`formula`。列への参照は `prop("列名")` の形。古い形式の数式は構文木の JSON のまま）・コメントのレコードのキー名）と、DB の行のプロパティに入っている人の ID と名前（`users`）を JSON で返す。本文は返さない。「読めない」「書けない」ときの原因調査に使う。`crdt_block_id` を渡したときだけ、そのブロックの `crdt_data`（文字を含む）をそのまま付ける |

書き込み用ツール（`NOTION_ALLOW_WRITE=1` のときだけ登録。書き込んだあと対象を読み直して返す）:

| ツール                  | 内容                                                                                                                                      |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `notion_create_db_row`  | DB に行を1つ作る。タイトル・プロパティ（名前で指定）・本文（Markdown）。`database` には DB の URL か、DB を1つだけ含むページの URL を渡す |
| `notion_update_db_row`  | DB の行のタイトルやプロパティを、指定したものだけ上書きする。空文字で値を消す（`destructiveHint: true`）。タイトルは `title` 引数か、`properties` の「タイトル」「title」で書ける（タイトルの列の名前が空の DB でも）。DB の行ではない普通のページは、`title` だけなら改名できる |
| `notion_create_page`    | 指定したページの下に子ページ（DB の行ではない普通のページ）を作る。タイトルと本文（Markdown）。親の本文の末尾に入る。ページのブロックを本文のブロックと同じ形（`properties.title` 入りの `set` → 親の `content` に `listAfter`）で作る |
| `notion_append_blocks`  | ページに Markdown をブロックとして追加する。既定は末尾、`position: "start"` でページの先頭（最初のブロックの前に `listBefore`）、`after` にブロック ID を渡すとその直後に挿入                                      |
| `notion_replace_blocks` | 同じ親の下で連続したブロックを、同じ位置で新しい Markdown に置き換える（`destructiveHint: true`）                                         |
| `notion_replace_text` | ブロックの中の文字列を1か所だけ書き換える（`destructiveHint: true`）。ブロックを作り直さないので、ほかの書式・メンション・コメントは残る。表は行の ID と `column` で指定。書いたあとブロックだけを読み直し、送った内容と違えば警告を付ける。コメントの付いた文字を直してもコメントが新しい文字に残ること、表のセルも直せることを実データで確認済み（2026-12-31） |
| `notion_delete_blocks`  | 本文のブロックを削除する（`destructiveHint: true`）。ページ・DB は対象外                                                                  |
| `notion_delete_page`    | ページか DB の行をゴミ箱に移す（`destructiveHint: true`）。DB そのものとワークスペース直下のページは対象外                                |
| `notion_restore_page`   | ゴミ箱のページか DB の行を元の場所に戻す。親もゴミ箱にあるときは、先に親を戻すよう返す |
| `notion_move_page`      | ページか DB の行を、同じワークスペースの別のページの下（末尾）か DB に移す（`destructiveHint: true`）。別の DB への行の移動・DB そのもの・ワークスペース直下のページは対象外 |
| `notion_add_comment`    | コメントする。`discussion_id` でそのスレッドに返信、`block_id` + `quote` でそのブロックの文字列を選んだ新しいコメント、どれも無ければページへのコメント。本文はインラインの Markdown が使える |
| `notion_resolve_comment` | スレッドを解決済みにする（`resolved: false` で戻す）                                                                                     |
| `notion_delete_comment` | 自分のコメントを1件削除する（`destructiveHint: true`）。本文は戻せないので、消した本文を結果の先頭に返す。他人のコメントはエラー |
| `notion_update_table_cell` | 表のセルを1つ書き換える（`destructiveHint: true`）。列は何列目か・見出しの文字・列の ID のどれか。`mode: append` は今の値の後ろに改行して足すので、メンションなどの書式は残る。`expected_last_edited_time` を渡すと、読んだあとに行が変わっていたら書かずにエラー |
| `notion_add_table_row`  | 表に行を1つ足す。セルは列の順の配列（足りない列は空）。`after` に行の ID を渡すとその直後、省略すると末尾                                 |

- ブロック ID は `notion_get_page` の `block_ids: true` で出す（本文の末尾に、ID・型・先頭の文字のブロック一覧が付く）。表は、列の番号・ID・見出しと、各行の全セルの今の値（改行は `\n`）・行の `last_edited_time` を出す
- 表のセルは、行（`table_row`）の `properties` に列の ID をキーにして入っている（列の ID と順番は表の `format.table_block_column_order`）。セルの書き換えは DB の行と同じ `updateBlockPropertyValue`、行の追加は `table_row` のブロックを作って表の `content` に `listAfter`。セル内の改行は `["\n"]` の区切り
- 表の行を `notion_replace_blocks` や `notion_append_blocks` の `after` に渡すとエラーにする（Markdown の表は表ブロックになるので、表の中に表ができるため）。表を丸ごと置き換えると列の幅・メンション・コメントが失われるので、部分的に直すときはセルと行のツールを使う
- 置き換えは「最後の対象の直後に新しいブロックを入れてから、対象を消す」。ブロックの ID が変わるので、付いていたコメントは消える。作り直せない種類（画像・トグル・トグル見出し・DB など）が入っていたらエラー（トグル見出しは普通の見出しに戻り、中のブロックが外に出てしまうため）。数式・文字色と、新しい Markdown に同じものが無いメンションは `allow_format_loss: true` を求める（`lostMarks`。リマインダーや表示形式の付いた日付は Markdown で表せないので、いつも失われる扱い）
- 文字列の書き換え（`replaceText`）は、今の装飾配列を文字の位置で切り分けて差し替え、`title`（表は列）をまるごと `set` し直す。新しい文字は、元の文字全体に共通の書式と、かかっていたコメントの印（`["m", スレッドID]`）を引き継ぐ。見つからない・2か所以上ある・メンションや数式を含む・コメントの印が全部消えるときは、送る前にエラーにする
- 削除はブラウザと同じく `alive: false` にして親の `content` から外すだけで、レコードは残る。ページはゴミ箱から、ブロックはページの履歴から戻せる。完全な削除・ゴミ箱を空にする操作は作らない
- 復元は Web アプリと同じ `restoreRecord`（`{ pointer: { table: "block", id, spaceId } }`）。トランザクションではなく専用のエンドポイントで、元の場所に戻すのはサーバー側
- 移動は、元の親の `content` から `listRemove` → ページの `parent_id`・`parent_table` を `update` → 新しい親の `content` に `listAfter`。親が DB のときは `content` の操作が無い。列の値は行のブロックに残るので、ページの下に移すと見えなくなるだけで、元の DB に戻せば見える。ただし自動採番の ID は、戻したときに新しい番号が振られる（ゴミ箱からの復元では変わらない）。ページ自身の `permissions` は変えない
  - 実データで確認したこと（2027-01-01）: ページと行の移動（本文・子ページも付いてくる）、行をページの下に出して DB に戻す、ページと行の復元（親の本文にも戻る）、親がゴミ箱にあるときに止まること。コメントの付いたページの移動と、ページを別の DB に入れることは未確認
- プロパティの値: テキストは本文と同じインラインの Markdown を書式にする（読み取りが出す形と同じ）。select / status は既存の選択肢名（無い名前はエラーにし、選べる値を返す。新しい選択肢は作らない）、multi_select は配列かカンマ区切り、date は `YYYY-MM-DD` か `YYYY-MM-DD HH:mm`（範囲は `..` でつなぐ。読み取りが出す `→` と `（Asia/Tokyo）` もそのまま受け付ける。時刻にはタイムゾーンが要るので、無ければ `NOTION_TIME_ZONE`、それも無ければこのマシンのタイムゾーンを付ける）、person はユーザー名かユーザー ID、relation はページの URL か ID、checkbox は true / false。formula・rollup・作成日時などの自動の列は書けない
- Markdown で使えるもの: 見出し（`#`〜`####`。見出し4のブロックの型は `header_4`）・段落・箇条書き（字下げで入れ子）・番号付き・ToDo・引用・コード（言語名は `ts` → TypeScript のように Notion の表示名に直す）・区切り線・表（`| --- |` の行があれば1行目が見出し）。インラインは `**太字**`・`*斜体*`・`` `コード` ``・`~~取り消し線~~`・`[リンク](URL)`（入れ子可。リンクの文字に入る角括弧は、対になったものを1段まで）・メンション。メンションは `inline` が印（`newMentions`）を付け、`submit` が送る前にページと人が実在するかを確かめて、ページにはスペース ID を足す（無ければ送らずにエラー）。本文・表・コメントに書けること、置き換えても残ることを実データで確認済み（2026-12-31。相手に通知が届くかは未確認）。読み取り側（`render.ts`）が出す記法と同じなので、読んだ Markdown を直して置き換えれば書式は保たれる

`notion_query_db` の仕組み:

- `notion-client` の `getCollectionData` は、渡したビューのオブジェクト（`query2.filter.filters`・`format.property_filters`・`query2.sort`）からリクエストを組み立てる。保存されたビューの代わりに、こちらの条件だけを入れたものを渡す。キーワードは `searchQuery`
- 演算子の名前と値の形は `src/query.ts` の `OPERATORS` と `filterValue`。合っているかは、Web アプリで同じ条件のビューを保存し、`notion_inspect` の `views` と比べる
- リクエストに「先頭から飛ばす」指定が無いので、`offset` のぶんも読んでから捨てている
- 実データで確かめたこと（2026-12-31）: 保存されたビューの絞り込みは重ならず、ビューで隠れている行も出る。`searchQuery` はタイトルとプロパティに一致し、本文には一致しない
- 実データで確かめた条件: ID・select・checkbox（未設定の行は false に一致）・日付・作成日時・人・リレーション・数値・テキスト・`match: any`・`is_empty`。**`status` 型は未確認**（試した DB に無かった）
- `userTimeZone` は `defaultTimeZone()` を渡す。ライブラリの既定は `America/New_York` で、そのままだと日の区切りがずれる

`notion_get_file` の仕組み:

- 署名つきの URL でも、Cookie が無いと 403 になる（User-Agent は関係ない）。Cookie を送るのは `COOKIE_HOSTS`（Notion のホスト）だけで、転送は自前でたどり、ほかのホストへは付けない
- 画像: `/image/<source>?table=block&id=…` に `token_v2` を付けて GET すると、`img.notionusercontent.com` へ転送されて取れる（SVG も同じ）
- 画像以外: `file.notion.com` は `token_v2` だけでは 403 で、`file_token` の Cookie も要る。`getTasks`（`taskIds: []`）の応答の `Set-Cookie` で付いてくるので、毎回もらってから署名つきの URL を取りに行く。画像が取れなかったときもこちらを試す
- 取れなかったときは、試した先・ステータス・もらった Cookie の名前を返す（トークンや署名の値は出さない）
- 2026-12-31 に PNG・draw.io の SVG・PDF を実データで取得できた。動画・音声は未確認
- MCP の画像として返せる種類に SVG は無いので、保存したファイルを読む。draw.io の SVG は、文字がそのまま読め、ブラウザで PNG にすれば見た目も確かめられる

環境変数（`.mcp.json` の `env` で渡す）:

| 変数                     | 内容                                                                                                |
| ------------------------ | --------------------------------------------------------------------------------------------------- |
| `NOTION_TOKEN_V2`        | ブラウザの Cookie `token_v2`。必須                                                                  |
| `NOTION_ACTIVE_USER`     | Cookie `notion_user_id`。複数アカウントでログインしているとき用。書き込みの作成者・更新者にも使う   |
| `NOTION_SPACE_IDS`       | 検索対象に常に含めるワークスペース ID（カンマ区切り）。任意                                         |
| `NOTION_API_BASE_URL`    | 非公開 API のベース URL。既定は `notion-client` の `https://app.notion.com/api/v3`                  |
| `NOTION_ALLOW_WRITE`     | `1` で書き込み用ツールを登録する。未設定なら読み取り専用                                            |
| `NOTION_WRITE_SPACE_IDS` | 書き込みを許すワークスペース ID（カンマ区切り）。ここに無いワークスペースへの書き込みはエラーになる |
| `NOTION_USER_AGENT`      | 送る User-Agent。任意。既定は Mac の Chrome（`write.ts` の `browserHeaders`）                       |
| `NOTION_CLIENT_VERSION`  | 書き込みに付ける `notion-client-version`。任意。既定は、最初の書き込みの前にログインページから読む  |
| `NOTION_TIME_ZONE`       | 時刻つきの日付をタイムゾーンなしで書いたときに付けるタイムゾーン（例: `Asia/Tokyo`）。日付で絞り込むときの日の区切り（`userTimeZone`）にも使う。任意。既定はこのマシンのタイムゾーン |

## 開発

```sh
npx tsc          # ビルド（dist/ に出力）
```

- TypeScript 7 は `@types` を自動で読まないので、`tsconfig.json` の `types: ["node"]` を消さない
- MCP サーバーは起動時のコードで動き続ける。ビルド後は `/mcp` で `notion` を再接続するか IDE を再起動しないと反映されない
- 動作確認は Claude Code から実際のツールを呼ぶ。トークンを読むスクリプトを別に書いて叩かない（トークンは `.mcp.json` の中だけに置く）
- 読めない・空になるときは、まず `notion_inspect` で型と `collectionQuery` のキーを見る。これまでの不具合はどれも「想定外の型／結果キー」だった
- 書き込みが 400 になったら、エラーに付く Notion の応答本文（`name` / `message`）を見る。Web アプリの形と比べるときは、DevTools の Network で `saveTransactionsFanout` の Payload を見る（Headers は Cookie が入っているので貼らない）
- Notion の JSON ではなく Cloudflare の HTML が返ったときは、トークン切れと取り違えないように、エラーコード・Ray ID・`retry-after` をエラーに出す（`server: cloudflare` ヘッダーは Notion 自身の応答にも付くので、判定に使わない）

## 書き込みの仕組み（2026-10-05 に Web アプリのリクエストで確認）

- エンドポイントは `saveTransactionsFanout`。ボディは `{ requestId, transactions: [{ id, spaceId, debug, operations }] }`。1回のツール呼び出しを1トランザクションで送るので、弾かれたときは何も書き込まれない
- ヘッダーは Web アプリに合わせる。すべてのリクエストに User-Agent（Chrome）・`Origin`・`Referer`・`Accept-Language`・`notion-audit-log-platform: web`、書き込みにはさらに `notion-client-version` と `x-notion-space-id`。`notion-client-version` は、ログインページの HTML の `version:"23.13.…"` から読む（ほぼ毎日変わる）
- 書き込みは再試行しない（`retry: 0`）。`notion-client` の既定は3回まで再試行で、届いていた書き込みが二重になりうるため
- ブロックの作成: `set`（`id`・`type`・`parent_id`・`parent_table`・`alive: true`・作成者と日時）→ 親の `content` に `listAfter`。DB の行は `parent_table: "collection"` で、`listAfter` はしない
- **プロパティの値は `updateBlockPropertyValue`**（`args: { primitiveOp: { command: "set", args: 値 } }`、`blockPropertyValueExpectedVersions: {}`、`additionalUpdatedPointers`）。`path: ["properties", id]` への素の `set` は 400 になる
- 値の形は従来の装飾配列（`[["値"]]`、日付・人・リレーションは `["‣", [["d" | "u" | "p", ...]]]`）。select の値は `[["選択肢名"]]`
- 新しいページは文字を `crdt_data`（CRDT 形式）で持ち、Web アプリは1文字ずつ `insertText` / `deleteText` を送る。ただしサーバーは `properties.title` との間で同期するので、こちらは従来の `properties.title` で送ってよい（ブラウザでの表示とその後の編集も問題なし）
- ID は Web アプリでは独自の規則で作られている（ワークスペースごとに頭が揃う）が、ランダムな UUID（`randomUUID()`）でも受け付けられる
- Web アプリの DB の行の作成は `saveTransactionsFanout` に出てこなかった（別の経路）。こちらは `set` で作って問題なく動いている

### コメント（2026-10-09 に Web アプリのリクエストで確認）

- 新しいスレッド: `discussion` を `update` で作る（`type: "default"`・`parent_id`（ページかブロック）・`parent_table: "block"`・`resolved: false`）→ 最初のコメント → 親ブロックの `discussions` に `listAfter`
- コメント: `comment` を `set`（`parent_id`: スレッド・`parent_table: "discussion"`・`alive`・日時・`version: 1`）→ スレッドの `comments` に `listAfter` → `text` を従来の装飾配列で `set` → `created_by_*` を `update`。返信はこのコメントの部分だけ
- 文字を選んでのコメント: 上に加えて、ブロックの CRDT の文字に `addAnnotation`（`opVersion: 2`、`annotation: ["m", スレッドID]`）で印を付け、スレッドの `context` に対象の文字列を入れる
  - 範囲は CRDT の文字 ID で指定する。`crdt_data.title.n[r].s.i` の文字のかたまり（`t: "t"`）は、先頭の文字の ID（`[レプリカ, 通し番号]`）と文字数（`l`）を持ち、n 文字目の ID は通し番号に n を足したもの。始まりは `anchor: "before"`、終わりは `anchor: "after"`
  - 消された文字は、`l` が負（消された文字数）で `c` の無いかたまりとして残る。通し番号は使ったままなので、文字の並びからは飛ばし、ID の計算はそのままでよい（これを知らずに、文字を消したことのあるブロックでエラーにしていた）
  - 指定した文字列が見つからない・2か所以上ある・知らない形のかたまりがある・文字数が合わないときは、送る前にエラーにする
  - `addAnnotation` の `id` は、操作ごとに新しいレプリカ ID（ランダム 12 文字）と通し番号 1 にしている
- 解決: スレッドを `update` で `resolved: true`
- 削除（ページ全体へのコメント。2026-11-27 に Web アプリのリクエストで確認）: コメントの `text` と `content` を空の配列で `set`、`deleted_at` を `update`、`last_edited_time` を `set`。`alive` は変えず、スレッドにも触らない。応答は `{}`。レコードは残るが本文は消えるので戻せない。読み取り側は `deleted_at` のあるコメントを出さず、コメントが残っていないスレッドも出さない。各コメントの ID は読み取りの「コメント」の節に出す
- 削除（本文のブロックに付いたコメント）: 上の形は 400（`Tombstone comment must belong to a page-level non-property discussion`）で拒否される。コメントの `alive` を `false` に `update` し、スレッドの `comments` から `listRemove` する。Web アプリのリクエストは見ておらず、実データで試して通った形（2026-12-31。返信のあるスレッドで1件だけ消しても、残りは無事）
  - スレッドが空になっても、文字に付いた印（`["m", スレッドID]`）は残る。そのため、その文字をすべて消す `notion_replace_text` は「コメントの付いた文字が消える」としてエラーになる
- Web アプリは自分を通知の対象にする `user_seen_record` の `update` も送っているが、こちらは送っていない（自分のコメントへの返信の通知が来ないかもしれない）

## 方針

- **書き込みはオプトイン。** `token_v2` にはスコープがなく、アカウントでできることは全部できる。`NOTION_ALLOW_WRITE=1` のときだけ書き込み用ツールを登録し、`NOTION_WRITE_SPACE_IDS` のワークスペースに限る
- **戻せる操作だけ。** 追加・更新・置き換え・ゴミ箱への移動まで。例外はコメントの削除で、自分のコメントに限り、消した本文を返して書き直せるようにしている。完全な削除・ゴミ箱を空にする・共有設定の変更・招待・権限変更・DB の列や選択肢の削除・DB そのものの削除は実装しない。読んだページにプロンプトインジェクションが紛れていた場合などに、取り返しのつかない操作をさせないため。DB の列や選択肢を**足す**のは戻せるので、入れてよい（issue にある）
- **大量取得の機能は入れない。** ワークスペース丸ごとのエクスポートやクロールはしない
- **トークン・ワークスペース ID・ページ ID をリポジトリに入れない**

## やること

GitHub の issues で管理する。ここには書かない。
