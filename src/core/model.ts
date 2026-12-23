/** 解析コアのデータ契約(docs/SPEC.md §3)。vscode に依存しない。 */
export type Lang = 'c' | 'python' | 'js' | 'ts';
export type Loc = { file: string; line: number; col: number; endLine: number; endCol: number };
/** ソース上の範囲 [開始行, 開始列, 終了行, 終了列](0 始まり) */
export type Span = [number, number, number, number];
export type Certainty = 'certain' | 'possible' | 'unresolved';
export type AccessKind = 'read' | 'write' | 'readwrite' | 'address';

export interface ParamInfo { name: string; type?: string }
export interface FunctionInfo {
  id: string; name: string; file: string; loc: Loc; params: ParamInfo[]; className?: string;
  isStatic: boolean; complexity: number; entry?: { kind: 'main' | 'isr' | 'task'; label: string };
  isMacro?: boolean; isModule?: boolean; decorators?: string[];
}
export interface VariableInfo {
  id: string; name: string; file: string; loc: Loc;
  scope: 'global' | 'fileStatic' | 'local' | 'param' | 'field' | 'register';
  type?: string; isVolatile: boolean; isPointer: boolean; ownerFunctionId?: string;
  isArray?: boolean; typeName?: string; isExtern?: boolean; isConst?: boolean;
  /** マクロが別名・固定アドレスを表すとき */
  aliasOf?: string; fixedAddress?: string; isRegisterBase?: boolean; isPseudo?: boolean;
  className?: string; paramIndex?: number; init?: string;
}
export interface CallSite {
  callerId: string; calleeId?: string; calleeText: string; loc: Loc; order: number;
  via: 'direct' | 'functionPointer' | 'method' | 'callback'; certainty: Certainty; context: ('loop' | 'branch')[];
  /** 抽出時の呼び出し番号(同じ式から複数の候補が出る)。"file:index" */
  site: string;
  /** 実引数の範囲(name はキーワード引数の名前) */
  args?: ArgSpan[];
}
export interface ArgSpan { at: Span; name?: string }
export interface Access {
  variableId: string; functionId?: string; kind: AccessKind; via: 'direct' | 'pointer' | 'macro';
  pointerPath?: string[]; certainty: Certainty; loc: Loc; field?: string;
}
export interface FieldInfo { name: string; type?: string; typeName?: string; isPointer?: boolean; isArray?: boolean; isStatic?: boolean }
export interface ClassInfo {
  id: string; name: string; file: string; loc: Loc; kind: 'class' | 'struct' | 'union' | 'enum' | 'interface';
  fields: FieldInfo[]; methodIds: string[]; bases: string[]; uses: string[]; decorators?: string[];
}
export interface Diagram {
  title: string; kind: string; mermaid: string; svg?: string; nodes: Record<string, Loc>;
  warnings: string[]; truncated?: { shown: number; total: number };
}

// ---- 抽出の中間表現 ----
/** ポインタ解析と変数アクセスの両方で使う式 */
export type PExpr =
  | { k: 'var'; name: string; id?: string; line?: number }
  | { k: 'addr'; e: PExpr }
  | { k: 'deref'; e: PExpr }
  | { k: 'member'; e: PExpr; name: string }
  | { k: 'index'; e: PExpr }
  | { k: 'call'; call: number }
  | { k: 'heap'; line: number }
  | { k: 'int'; text: string }
  | { k: 'union'; es: PExpr[] }
  | { k: 'list'; items: { field?: string; value: PExpr }[] }
  | { k: 'none' };

export interface RawAccess { fn: string; expr: PExpr; kind: AccessKind; loc: Loc }
export interface RawAssign { fn: string; lhs: PExpr; rhs: PExpr; loc: Loc; via?: 'assign' | 'init' | 'return' }
export interface RawCall {
  fn: string; callee: PExpr; name: string; args: PExpr[]; loc: Loc; order: number; context: ('loop' | 'branch')[];
  argAt?: ArgSpan[];
  /** Python/JS/TS のメソッド呼び出し */
  recv?: { kind: 'self' | 'super' | 'module' | 'typed' | 'class' | 'unknown'; type?: string; name?: string };
  isNew?: boolean;
}
/** at: 代入先の範囲 / from: 値の式の範囲 */
export interface Assign { target: string; value: string; at?: Span; from?: Span }
/** 式の中の分岐(&& || ?? と三項演算子)。body は at の条件のときだけ評価する。pick: 三項演算子の条件 */
export interface InnerCond { at: Span; body: Span; text: string; pick?: boolean }
/** at: 文(if・loop・switch は条件の式)の範囲 */
export type Flow = { inner?: InnerCond[]; /** C の goto の飛び先 */ label?: string } & (
  /** update: for の更新式(continue もここを通る) */
  | { k: 'stmt'; text: string; line: number; calls: number[]; assigns: Assign[]; at?: Span; update?: boolean; /** 式だけの関数の本体(値を返す) */ returns?: boolean }
  | { k: 'if'; cond: string; line: number; calls: number[]; at?: Span; then: Flow[]; else: Flow[] }
  | { k: 'loop'; cond: string; line: number; calls: number[]; at?: Span; body: Flow[]; doWhile?: boolean }
  /** exclusive: フォールスルーしない(Python の match) */
  | { k: 'switch'; subject: string; line: number; calls: number[]; at?: Span; cases: { label: string; body: Flow[] }[]; exclusive?: boolean }
  | { k: 'try'; line: number; body: Flow[]; handlers: { label: string; body: Flow[] }[]; final: Flow[] }
  | { k: 'jump'; type: 'return' | 'break' | 'continue' | 'throw' | 'goto'; text: string; line: number; calls: number[]; at?: Span });

export interface ImportInfo { module: string; names: { local: string; imported: string }[]; loc: Loc }

export interface FileFacts {
  file: string; lang: Lang;
  functions: FunctionInfo[]; variables: VariableInfo[]; classes: ClassInfo[]; imports: ImportInfo[];
  accesses: RawAccess[]; assigns: RawAssign[]; calls: RawCall[]; flows: Record<string, Flow[]>;
  /** C: タスク生成・#pragma などで入口と指定された関数名 */
  entries: { name: string; kind: 'isr' | 'task'; label: string }[];
  /** 型の別名 (typedef 名 → struct 名) */
  typeAliases: Record<string, string>;
  enumConstants: string[];
  /** C: 関数形式マクロの本体(展開はせず、参照している変数の警告に使う) */
  macros: { name: string; body: string; loc: Loc }[];
  warnings: string[];
  /** JS/TS: 公開名 → ファイル内の名前(default export など) */
  exportAs?: Record<string, string>;
}

export interface PtrEdge { from: string; to: string; kind: 'address' | 'assign' | 'arg' | 'return' | 'init' | 'load' | 'store'; loc: Loc }
export interface Dependency { from: string; to: string; kind: 'import' | 'call' | 'variable' }

export interface ProjectModel {
  files: string[];
  functions: Record<string, FunctionInfo>;
  variables: Record<string, VariableInfo>;
  classes: Record<string, ClassInfo>;
  calls: CallSite[];
  accesses: Access[];
  /** 指し先 → ポインタへ値が流れる辺 */
  ptrEdges: PtrEdge[];
  /** ポインタ(変数/フィールドのノード id) → 指し先ノード id */
  pointsTo: Record<string, string[]>;
  deps: Dependency[];
  flows: Record<string, Flow[]>;
  enumConstants: string[];
  warnings: string[];
  failures: { file: string; reason: string }[];
}

export function emptyFacts(file: string, lang: Lang): FileFacts {
  return { file, lang, functions: [], variables: [], classes: [], imports: [], accesses: [], assigns: [], calls: [], flows: {}, entries: [], typeAliases: {}, enumConstants: [], macros: [], warnings: [] };
}
