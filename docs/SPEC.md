# Code Atlas 仕様書（source of truth）

VS Code 拡張。開いたルート以下のコードを静的解析し、呼び出し・変数アクセス・ポインタ・UML を図にして PNG/SVG/Mermaid で出力する。

## 1. 目的 / 受入基準
- AC1 開いた全ワークスペースフォルダの C(.c .h) / Python(.py) / JS(.js .jsx .mjs .cjs) / TS(.ts .tsx .mts .cts) を解析する。
- AC2 関数を右クリック → 呼び出しグラフ(呼ぶ側/呼ばれる側/両方)、シーケンス、フローチャート(=アクティビティ)、タイミング、影響範囲。
- AC3 変数を右クリック → 読み書き図(どの関数が 読む/書く/アドレス取得)、ポインタ参照図(C)、影響範囲、状態遷移図、タイミング。
- AC4 C のポインタ経由の読み書きも変数の参照として出る。確実=実線、可能性あり=破線、解決不能は「未解決」と明示する(黙って省かない)。
- AC5 エクスプローラー(ファイル/フォルダ)の右クリック → クラス図、パッケージ図、コンポーネント図、設計資料の一括出力。
- AC6 図を PNG / SVG / Mermaid(.mmd) / Markdown(```mermaid 付き) で保存。Mermaid 文字列と PNG 画像はクリップボードにもコピーできる。
- AC7 図のノードをクリックすると該当行へ移動する。
- AC8 外部送信なし・追加インストールなし(オフラインで動く)。.vsix でインストールできる。
- AC9 1ファイルの解析失敗で全体を止めない。失敗・スキップしたファイルは件数と理由を Output に出す。
- AC10 Shift_JIS(CP932) のソースも文字化けせず解析する(UTF-8 fatal decode → 失敗時 shift_jis)。
- AC5 の一括出力は、入口・複雑な関数・グローバル変数ごとの図を種類ごとに30件までとし、超過件数を README に書く(大規模コードで終わらなくなるため)。
- 対象外(v1): C++、実時間のタイミング、実行ログ取り込み、未使用/循環依存の検出。

## 2. 構成
```
src/core/        vscode に依存しない純粋 TS(vitest で単体テスト)
  model.ts parser.ts decode.ts scan.ts
  extract/{c,python,js}.ts   AST → FileFacts
  link.ts                    FileFacts[] → ProjectModel(名前解決)
  pointer.ts                 C ポインタ解析
  diagrams/*.ts              ProjectModel → Diagram
  report.ts                  設計資料
src/worker.ts    worker_threads で解析(UI を固めない)
src/extension.ts コマンド/メニュー/監視/webview 管理
src/webview/     mermaid 同梱の表示・出力
test/fixtures/{c,python,js,ts}/
```
- パーサ: web-tree-sitter + 公式 npm の同梱 wasm(tree-sitter-c / -python / -javascript / -typescript[typescript,tsx])。ビルド時に dist/ へコピー。バンドルは esbuild。
- 言語追加は extract/ に1ファイル足し、登録表に1行足すだけで済む形にする。

## 3. データ契約
```ts
type Loc = { file: string; line: number; col: number; endLine: number; endCol: number }  // 0始まり, file はルート相対('/'区切り)
type Certainty = 'certain' | 'possible' | 'unresolved'
interface FunctionInfo { id: string; name: string; file: string; loc: Loc; params: ParamInfo[]; className?: string;
  isStatic: boolean; complexity: number; entry?: { kind: 'main'|'isr'|'task'; label: string } }
interface VariableInfo { id: string; name: string; file: string; loc: Loc; scope: 'global'|'fileStatic'|'local'|'param'|'field'|'register';
  type?: string; isVolatile: boolean; isPointer: boolean; ownerFunctionId?: string }
interface CallSite { callerId: string; calleeId?: string; calleeText: string; loc: Loc; order: number;
  via: 'direct'|'functionPointer'|'method'|'callback'; certainty: Certainty; context: ('loop'|'branch')[] }
interface Access { variableId: string; functionId?: string; kind: 'read'|'write'|'readwrite'|'address';
  via: 'direct'|'pointer'|'macro'; pointerPath?: string[]; certainty: Certainty; loc: Loc }
interface ClassInfo { id; name; file; loc; kind:'class'|'struct'|'union'|'enum'|'interface'; fields; methodIds; bases; uses }
interface Diagram { title: string; kind: string; mermaid: string; svg?: string; nodes: Record<string, Loc>; warnings: string[]; truncated?: { shown: number; total: number } }
```
補足(実装で追加した項目): CallSite.site(抽出時の呼び出し番号)、Access.field、VariableInfo.init など。指し先が解決できない参照の variableId は `unresolved:<式>`。

id は `file#name`(メソッドは `file#Class.name`、ローカルは `file#func.name`、同名重複は `@line` を付ける)。

## 4. 解析仕様
### 4.1 共通
- 除外: node_modules .git dist build out .venv venv __pycache__ と設定 `codeAtlas.exclude`。1ファイル上限 `codeAtlas.maxFileSizeKB`(既定1024)。
- 保存/追加/削除を監視し、そのファイルだけ再抽出 → 再リンク。
- 名前解決の優先順: 同スコープ → 同ファイル → import/include 先 → 全体で一意。候補が複数なら全候補を possible、なければ unresolved(外部関数として表示)。C の static は同ファイルのみ。
### 4.2 C(組み込み)
- パース前に独自拡張を**同じ長さの空白へ置換**(行・列を保つ): __interrupt __irq __far __near __huge __root __no_init __ramfunc __flash __sfr、`@ 0x...` 配置指定、__attribute__((...))、__declspec(...)。設定 `codeAtlas.c.ignoreKeywords` で追加可。割り込み指定は置換前に記録する。
- 割り込み: __interrupt/__irq/interrupt 属性、`ISR(vec)`、`#pragma interrupt|vector` で指定された関数、名前 `*_IRQHandler` `*_Handler` `*_ISR` `isr_*`。設定 `codeAtlas.c.isrPatterns`。
- タスク: xTaskCreate[Static] / osThreadNew / osThreadCreate / tx_thread_create / OSTaskCreate / pthread_create に渡した関数、ITRON の `TASK name(...)` と CRE_TSK。設定 `codeAtlas.c.taskCreators`。
- レジスタ: `#define REG (*(volatile T*)0x...)` は scope='register' の変数として扱う。関数形式マクロは中身を展開せず、呼び出しとして扱う。
- #if の両側を解析する(ビルド構成は判定しない。警告に明記)。
- extern 宣言は定義へ統合する。定義がワークスペースに無い名前は `extern:名前` の外部変数にする。宣言の無い名前への書き込み(デバイスヘッダの PORTB など)も同じ扱いで残す。
- 関数形式マクロの中で参照するグローバル/レジスタは図に出ないため、警告に名前を出す。
### 4.3 ポインタ解析(pointer.ts)
- Andersen 型(包含ベース)、フロー/文脈非依存、不動点まで反復(値が変わった所を読む文だけを再評価する作業リスト方式)。
- 1つのポインタの指し先は64件まで。超えた分は省略し、該当する参照・呼び出しに「未解決(ほかの候補)」を併記して警告する(引数が全体に広がると解析が終わらないため)。pointerPath は参照に近い側の32段まで。構造体はフィールド別、配列は1要素に縮約。
- 対象: `p=&x` `p=q` `*p=q` `p=*q` 配列→ポインタ、`p->f` `s.f`、実引数→仮引数、戻り値、構造体/配列の初期化子、関数ポインタ(テーブル含む)、キャスト(透過)、malloc 系(行ごとのヒープ対象)。
- 未知の流入: 外部関数に渡した値からたどれる場所(書き換えの分かる標準関数は書き込み先だけ)と関数、呼び出し元の無い関数の引数、一度も代入も初期化も無いグローバル/レジスタ(配列・構造体は除く。未初期化のローカルは対象外)。
- `*p` の読み書きは指し先すべてへの Access にする。指し先が1つで未知の流入がない → certain、それ以外 → possible、空 → unresolved。
- pointerPath に「アドレス取得 → 代入/引数渡し → 参照」の経路を持たせ、ポインタ参照図の辺にする。
- 整数アドレスのキャストは「固定アドレス 0x…」の対象にする。
### 4.4 Python / JS / TS
- 関数・メソッド・アロー関数・クラス・継承・import/require/export・モジュール変数の読み書き(Python は global/nonlocal を考慮)。
- `self.x` / `this.x` はフィールド。レシーバの型は、コンストラクタ代入と TS の型注釈・Python の型ヒントから分かる範囲だけ使う。分からなければ名前一致で possible。
- 関数を引数に渡したら via='callback'、possible。

## 5. 図(すべて Mermaid 文字列を持つ)
| 図 | 生成元 | Mermaid |
|---|---|---|
| 呼び出しグラフ / 影響範囲 | CallSite, Access | flowchart |
| 変数読み書き / ポインタ参照 | Access | flowchart(書=赤, 読=青, アドレス=灰。ISR/タスクは別形状) |
| シーケンス | 起点から CallSite を order 順に展開。参加者=関数/ファイル切替。loop/alt を反映 | sequenceDiagram |
| アクティビティ(フローチャート) | 関数の制御フロー。複雑度を題に表示 | flowchart |
| 状態遷移 | switch(状態変数) または if 比較 + 状態変数への代入(enum/定数) | stateDiagram-v2 |
| クラス(C は struct) / オブジェクト | ClassInfo / グローバル実体 | classDiagram |
| パッケージ / コンポーネント / 複合構造 | フォルダ・ファイル間の依存 / 公開関数 / 所有フィールド | flowchart + subgraph |
| コミュニケーション / 相互作用概要 | シーケンスと同じ情報を番号付きの辺で / 起点別の流れ | flowchart |
| タイミング | 順序ベース。横軸=ステップ。レーン=関数(実行中 High)と変数(値/変化点)。変数が対象のときは §5.1 | 自前 SVG + Mermaid は gantt 近似 |
| ユースケース / 配置 / プロファイル | 推定の下書き(入口関数、main/ISR/タスク、デコレータ等)。題に「推定・要編集」と必ず出す | flowchart |
- 深さ `codeAtlas.maxDepth`(既定4)、ノード数 `codeAtlas.maxNodes`(既定150)。超過は truncated に入れ「N/M 件を表示」と図に出す。
- ラベルは必ずエスケープする。ノード id は n0,n1… の連番(ソース由来の文字を id に使わない)。
- タイミングは分岐を区別せず、たどった順に並べる(ループは1回)。
- §5.1 変数のタイミング(逆追跡):
  - 対象の変数への書き込みから、**値の元**(右辺で読む変数)と**実行条件の元**(囲む if / loop / switch、手前で抜ける return・break・goto、待ちループ、式の中の `&&` `||` `?:`、呼び出し元までの条件、関数ポインタを選ぶ条件)をさかのぼる。段数は `maxDepth`。
  - ローカル変数・引数・戻り値は、その元のグローバル変数・レジスタ・フィールドまで展開し、レーンには出さない。引数・出力引数・呼び出しの条件は、呼び出しごとに区別する。対象が引数のときは、渡された実引数をさかのぼる。構造体はフィールド単位。
  - 出す関数は、それらを書き換える関数、その呼び出し元、値を返す関数だけ。
  - 並びは起点(main / 割り込み / タスク / 呼び出し元のない関数)ごとの実行順。無限ループの前は「初期化」として先頭に置き、区間どうしは「原因を書く区間 → 使う区間」の順。実際の割り込み時期ではない。
  - 書き込みが possible、または経路に possible の呼び出しがあれば `?` を付ける。
  - 80 ステップ・関数 20・変数 20 に収まらないときは段数を自動で減らし、警告に出す。追わなかった変数と、含まれない未解決のポインタ書き込みも警告に出す。
  - 1回の問い合わせの仕事量と呼び出し元の数に上限を設け、超えたら途中までと警告に出す。
  - ポインタの指し先の変更(`p = &x`)は原因に数えない(ポインタ参照図で見る)。
- 「未解決」の参照は読み書き図・ポインタ参照図の両方に件数と場所(先頭8件)を出す。どの変数に当たるか分からないため、グローバル変数の図すべてに出る。
- 共有変数の注意: 読み書き図で、ISR/タスクと他の文脈の両方から触られ、かつ書き込みがある変数は「共有(競合の可能性)」、さらに volatile でなければ「volatile なし」と表示。
- 図に「静的解析による推定」の注記を1行入れる。

## 6. 操作
- エディタ右クリック: サブメニュー「Code Atlas」。カーソル位置の識別子を判定し、対象外なら理由を通知。項目は §1 AC2/AC3。加えて「すべての図から選ぶ…」(QuickPick で全図)。
- エクスプローラー右クリック: AC5。
- コマンドパレット: 再解析、全図の選択、一括出力。
- webview: ズーム/パン、深さ変更、方向切替、参加者(関数/ファイル)切替、出力ボタン(PNG[倍率1/2/4・背景白/透過] / SVG / Mermaid / Markdown / 画像コピー / Mermaidコピー)。
- UI は日本語。
- webview は CSP(nonce、default-src 'none')を設定し、mermaid は securityLevel 'strict'、flowchart.htmlLabels=false(PNG 化で canvas を汚染しないため)。webview から受けた file/行はモデル内の nodes に限り開く。
- 画像コピーが使えない環境では、理由を出して PNG 保存に誘導する。

## 7. 設計資料の一括出力
出力先フォルダを選ぶ → `README.md`(目次・概要・警告)、`functions.csv/.md`(関数, ファイル, 行, 引数, 複雑度, 呼ぶ数, 呼ばれる数, 種別)、`globals.csv/.md`(変数, 型, volatile, 書く関数, 読む関数, 確実/可能性)、`diagrams/*.mmd|svg|png`、図を埋め込んだ `design.md`。CSV は UTF-8 BOM 付き・CRLF、`=+-@` で始まるセルは先頭に `'` を付ける。既存ファイルがあるときは上書き前に確認。

## 8. テスト観点
- 単体(core): 抽出(言語別)、名前解決(static 同名、extern)、ポインタ(二重ポインタ、引数渡し、構造体フィールド、関数ポインタ表、未知流入で possible)、独自拡張の置換で行列がずれない、Shift_JIS、ISR/タスク検出、状態遷移、複雑度、エスケープ、上限、CSV。
- 全図の Mermaid を実物の mermaid.parse に通し構文エラー0。
- 統合: @vscode/test-electron でインストール済みの VS Code を専用のユーザーデータ/拡張フォルダで起動し(ダウンロードしない)、fixture を開いてコマンド実行 → webview 生成まで。
- 出力: 実ブラウザで webview の HTML を開き、PNG/SVG が空でないことを確認。
- 性能: 生成した C 1,000 ファイル(計20万行程度)の解析時間を計測して記録(目標60秒以内)。
