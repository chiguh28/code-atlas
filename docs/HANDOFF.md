# 引き継ぎ書（コードを全部読まずに変更するための地図）

**使い方**: まずこのファイルだけを読む。「変えたいこと」の表で場所を決め、`grep -n 関数名 ファイル` で該当範囲だけを読む。
仕様の細部が必要なときだけ [SPEC.md](SPEC.md) の該当節を読む(§4 解析、§5 図、§6 操作、§7 一括出力)。
行番号はずれるので書かない。関数名で探すこと。ファイルや関数を増やす・移すときは、この文書も同じコミットで直す。

## 1. 処理の流れ
```
extension.ts(CodeAtlas) → analyzer.ts → [worker.ts] → core/project.ts
   scan → decode → extract/{c,python,js} … 1ファイル = FileFacts(AST はここまで。以後 AST は使わない)
   link.ts(+ symbols.ts, pointer.ts)   … FileFacts[] → ProjectModel
extension.ts → diagrams/index.ts buildDiagram(model, kind, target, options) → Diagram(mermaid / svg / nodes)
   → panel.ts → webview/main.ts(mermaid 描画・PNG/SVG 化) → メッセージで extension.ts へ戻る
```
- 型はすべて `core/model.ts`(約120行)。**コードを読むなら最初にここ**。
- 拡張 ⇔ worker / webview のメッセージは `protocol.ts`(30行)。
- `src/core/` は vscode を import しない。だから vitest だけで試せる。

## 2. 変えたいこと → 場所
| 変えたいこと | ファイル: 関数 | テスト |
|---|---|---|
| コマンド・メニュー・設定を足す | `package.json` contributes + `extension.ts`: activate / options | integration/suite.cjs |
| 右クリック位置の対象の判定 | `core/locate.ts`: locate、`extension.ts`: cursorTarget | review.test.ts |
| 保存の反映・監視 | `extension.ts`: watch / apply、`core/queue.ts`、`core/project.ts`: update | update.test.ts |
| 除外・サイズ上限・複数フォルダ | `core/scan.ts`: scanRoots / isExcluded / relName | update / review |
| 文字コード | `core/decode.ts` | decode.test.ts |
| 言語を足す | `core/extract/` に1ファイル + `languages.ts`・`index.ts`(EXTRACTORS)に1行、`esbuild.mjs` に wasm | 言語別テスト |
| C の独自キーワード・割り込み指定 | `core/extract/c-preprocess.ts`: preprocessC / DEFAULT_C_KEYWORDS | preprocess.test.ts |
| C の構文 | `core/extract/c.ts`: declarator(宣言子) / expr(式) / stmt(文) / functionDef / macro | c.test.ts |
| Python / JS・TS の構文 | `core/extract/python.ts`・`js.ts`: expr / stmt / assignment / classDef・classDecl。共通は `script.ts` | script.test.ts |
| 名前解決(import / include / static) | `core/symbols.ts`: lookup / imported / reachable / moduleFiles | script / review |
| 割り込み・タスクの検出 | `core/link.ts`: entries / taskCreator(先頭の定数に既定値) | c.test.ts |
| 読み書きの判定 | `core/link.ts`: cAccess(C)、resolve / linkScript(他) | c / script |
| 呼び出し先の決定 | `core/link.ts`: cCall(C)、scriptCall(他) | c / script |
| 外部関数がポインタ先を書き換えるか | `core/link.ts` 先頭の表、`core/pointer.ts`: expose | review.test.ts |
| ポインタの指し先 | `core/pointer.ts`: lval(場所) / rval(値) / assignExpr / taint(出所不明) / solve | c / review / scale |
| 図を足す | `core/diagrams/*.ts` に関数 + `diagrams/index.ts` の DIAGRAMS に1行。メニューにも出すなら package.json | diagrams.test.ts |
| 呼び出し・影響範囲の図 | `diagrams/calls.ts` | diagrams.test.ts |
| 読み書き・ポインタの図、未解決の箱 | `diagrams/data.ts` | diagrams.test.ts |
| 「共有(競合の可能性)」の判定 | `diagrams/common.ts`: sharedState / contextsOf | review.test.ts |
| シーケンス・コミュニケーション | `diagrams/sequence.ts`、たどり方は `diagrams/walk.ts`: walkCalls | review.test.ts |
| フローチャート・状態遷移 | `diagrams/control.ts`: activityDiagram / stateDiagram | review.test.ts |
| タイミングの見た目 | `diagrams/timing.ts`: timingDiagram(SVG は自前、Mermaid は gantt で近似)。関数が対象のときのたどり方は collectSteps | diagrams / timing |
| 変数のタイミングのさかのぼり方 | `diagrams/backtrace.ts`: Tracer(items=文と条件 / sources=値の元 / expand=ローカル・引数の展開 / callConditions=呼び出し元の条件)、build(並べ方)、traceTiming(深さの自動調整)。仕様は SPEC §5.1 | timing.test.ts |
| クラス・パッケージなど構造系 | `diagrams/structure.ts` | diagrams.test.ts |
| 図の色・形・エスケープ・件数上限 | `diagrams/common.ts`: Graph / fnShape / escapeLabel / plainText | diagrams.test.ts |
| 画面・PNG/SVG 化・画像コピー | `webview/main.ts`、HTML と CSP は `webview-html.ts` | browser/webview.test.ts |
| 一括出力・CSV | `core/report.ts`、書き込みは `extension.ts`: exportAll | report.test.ts |

## 3. 壊してはいけないこと
1. **断定しない**: 特定できないものは `possible`、行き先不明は `unresolved` として必ず残す。`certain` は「指し先が1つ」かつ「出所不明の値が混ざらない」ときだけ。
2. 前処理(c-preprocess)は**同じ長さの空白**に置き換える。長さが変わると行・列がすべてずれる。コメントと文字列は対象外。
3. `loc` は 0 始まり、`file` はルート相対で `/` 区切り。id は `file#name`(詳細は SPEC §3)。
4. Mermaid のノード id は連番。ソース由来の文字は必ず escapeLabel / plainText を通す。
5. webview: CSP は `default-src 'none'` + nonce、mermaid は `strict`、`htmlLabels: false`(true だと PNG にできない)。開ける場所は `diagram.nodes` にあるものだけ。
6. コードを外部へ送らない。通信を足さない。
7. 図のテストは文字列の有無でなく、`test/core/edges.ts` で辺の集合全体を比べる。

## 4. 知っておくとよいこと
- Flow・Assign・実引数は、ソース上の範囲(`at` / `from`、model.ts の Span)を持つ。文とアクセスの対応は、この範囲に含まれるかで決める。抽出器で Flow を作るときは `ctx.collect(f, ノード)` に範囲を渡し、`at` を必ず入れる(抜けると逆追跡から漏れる)。
- `&&` `||` `?:` は `ctx.innerCond` で Flow の `inner` に記録する。JS のコールバック本体は `(コールバック)` という loop の Flow になる。C の goto の飛び先は Flow の `label`。
- 逆追跡は大きいコードで重くなりやすい。変えたら timing.test.ts の「規模」と `npm run perf` のタイミング2行を見る。
- ノード id の記法: 構造体フィールドは `変数id::フィールド`、戻り値の受け皿は `<ret>`(pointer.ts の rootOf / fieldOf)。
- ポインタ解析は作業リスト方式の Andersen 型。指し先は1ポインタ `MAX_TARGETS`(64)件まで。全ファイル分をまとめて解くので、1ファイルの更新でもリンクは全体をやり直す(約19万行で約2.6秒)。
- `resolve` 系を直すと影響が広い。直したら単体テスト全部を回す。
- 統合テストは**インストール済みの VS Code** を専用プロファイルで起動する。テキストのクリップボードは復元するが、画像は消える。
- ブラウザテストは Chrome か Edge が必要。
- 依存は `npm install --ignore-scripts` で入れる(tree-sitter のネイティブビルドは不要。wasm だけ使う)。
- `extension.ts` の Api(currentDiagram / receive)は統合テスト用。

## 5. 未解決・次の候補
- 未確認: 右クリックメニューの実操作、保存ダイアログ、画像コピー、深さ・方向・参加者の切り替え、実際の製品コードでの解析。
- 「未解決のポインタアクセス」の箱が C のグローバル変数の図すべてに出る。邪魔なら表示の切り替えを足す(data.ts)。
- `return (S){&x};`(位置指定)、`memcpy` 元の指し先、goto の行き先、構造体フィールド単位の図は未対応。
- 大規模コードでメモリを約1.4GB使う(モデルを worker から複製して渡すため)。
- そのほかの限界は README の「限界」。

## 6. コマンド
| 目的 | コマンド |
|---|---|
| 対象のテストだけ | `npx vitest run test/core/c.test.ts` |
| 単体 / 型 | `npm test` / `npm run typecheck` |
| ブラウザ / 統合 | `npm run test:browser` / `npm run test:integration`(それぞれビルド込み。並列で回すなら先に `npm run build` を1回行い、`package.json` の `&&` より後ろだけを実行) |
| 性能 / パッケージ | `npm run perf` / `npm run package` |

## 7. リリース手順（タグと GitHub Release は必ずセット）
1. `package.json` の version を上げ(`npm version --no-git-tag-version X.Y.Z`)、テストをすべて通してコミットし、`main` に入れて push。
2. `npm run package` で `code-atlas-X.Y.Z.vsix` を作る。
3. `git tag -a vX.Y.Z -m "vX.Y.Z"` → `git push origin vX.Y.Z`
4. `gh release create vX.Y.Z code-atlas-X.Y.Z.vsix --verify-tag --title "Code Atlas vX.Y.Z" --notes-file <変更点>`
5. `gh release download` で取り直した `.vsix` がインストールできることを確認する。

タグだけを push して終わりにしない。
