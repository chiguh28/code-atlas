import type { Diagram, FunctionInfo, Loc, ProjectModel, CallSite, Access } from '../model';
import { rootOf, fieldOf } from '../pointer';

export interface DiagramTarget { functionId?: string; variableId?: string; scope?: string }
export interface DiagramOptions { maxDepth: number; maxNodes: number; direction: 'LR' | 'TD'; participants: 'function' | 'file' }
export const DEFAULT_OPTIONS: DiagramOptions = { maxDepth: 4, maxNodes: 150, direction: 'LR', participants: 'function' };
export const NOTE = '静的解析による推定';

const ENTITIES: Record<string, string> = { '#': '#35;', '&': '#amp;', '"': '#quot;', '<': '#lt;', '>': '#gt;', '`': '#96;', '\\': '#92;', '|': '#124;', '{': '#123;', '}': '#125;', '%': '#37;', ';': '#59;' };
/** 引用符で囲む Mermaid ラベル用。改行は <br/> を使う側で付ける。 */
export const escapeLabel = (s: string): string => s.replace(/\s+/g, ' ').replace(/[#&"<>`\\|{}%;]/g, (c) => ENTITIES[c]);
/** 引用符が使えない場所(遷移やメッセージの文、メンバ名)は、記号を全角にする */
const WIDE: Record<string, string> = { '#': '＃', ';': '；', ':': '：', '{': '｛', '}': '｝', '<': '＜', '>': '＞', '"': '”', '`': '’', '%': '％', '~': '～', '|': '｜', '[': '［', ']': '］', '\\': '＼', '&': '＆', '*': '＊' };
export const plainText = (s: string): string => s.replace(/\s+/g, ' ').replace(/[#;:{}<>"`%~|[\]\\&*]/g, (c) => WIDE[c]).trim() || ' ';
export const withTitle = (title: string, body: string): string => `---\ntitle: ${JSON.stringify(plainText(`${title}(${NOTE})`))}\n---\n${body}`;

/** 図1枚ぶんの状態。ノード id は n0, n1… の連番にする。 */
export class Graph {
  private ids = new Map<string, string>();
  readonly nodes: Record<string, Loc> = {};
  readonly warnings: string[] = [];
  private lines: string[] = [];
  private links: { style?: string }[] = [];
  truncated?: { shown: number; total: number };

  has(key: string): boolean { return this.ids.has(key); }
  id(key: string, loc?: Loc): string {
    let id = this.ids.get(key);
    if (!id) this.ids.set(key, (id = `n${this.ids.size}`));
    if (loc) this.nodes[id] = loc;
    return id;
  }
  raw(line: string): void { this.lines.push(line); }
  /** label は改行区切りで渡す */
  node(key: string, label: string, opts: { shape?: Shape; cls?: string; loc?: Loc } = {}): string {
    const fresh = !this.ids.has(key);
    const id = this.id(key, opts.loc);
    if (fresh) {
      const [open, close] = SHAPES[opts.shape ?? 'box'];
      const text = label.split('\n').map(escapeLabel).join('<br/>');
      this.lines.push(`  ${id}${open}"${text}"${close}${opts.cls ? `:::${opts.cls}` : ''}`);
    }
    return id;
  }
  edge(a: string, b: string, label = '', opts: { dashed?: boolean; style?: string } = {}): void {
    const arrow = opts.dashed ? '-.->' : '-->';
    this.lines.push(`  ${a} ${arrow}${label ? `|"${escapeLabel(label)}"|` : ''} ${b}`);
    this.links.push({ style: opts.style });
  }
  limit(shown: number, total: number): void {
    if (total > shown) this.truncated = { shown, total };
  }
  private truncNote(): string | undefined {
    return this.truncated ? `${this.truncated.shown}/${this.truncated.total} 件を表示` : undefined;
  }
  diagram(kind: string, title: string, mermaid: string): Diagram {
    return { title, kind, mermaid, nodes: this.nodes, warnings: this.warnings, truncated: this.truncated };
  }
  flowchart(kind: string, title: string, direction: string): Diagram {
    const out = [`flowchart ${direction}`, ...this.lines];
    const note = this.truncNote();
    if (note) out.push(`  trunc["${escapeLabel(note)}"]:::note`);
    if (!this.ids.size) out.push(`  empty["${escapeLabel('該当する要素がありません')}"]:::note`);
    const styles = new Map<string, number[]>();
    this.links.forEach((l, i) => { if (l.style) styles.set(l.style, [...(styles.get(l.style) ?? []), i]); });
    for (const [style, idx] of styles) out.push(`  linkStyle ${idx.join(',')} ${style}`);
    out.push(...CLASS_DEFS);
    return this.diagram(kind, title, withTitle(title, out.join('\n')));
  }
  note(): string | undefined { return this.truncNote(); }
  body(): string[] { return this.lines; }
}

export type Shape = 'box' | 'round' | 'stadium' | 'hexagon' | 'diamond' | 'circle' | 'subroutine' | 'cylinder' | 'parallelogram' | 'flag';
const SHAPES: Record<Shape, [string, string]> = {
  box: ['[', ']'], round: ['(', ')'], stadium: ['([', '])'], hexagon: ['{{', '}}'], diamond: ['{', '}'], circle: ['((', '))'],
  subroutine: ['[[', ']]'], cylinder: ['[(', ')]'], parallelogram: ['[/', '/]'], flag: ['>', ']'],
};
const CLASS_DEFS = [
  '  classDef root stroke-width:3px,stroke:#6a1b9a',
  '  classDef external stroke-dasharray:4 3,fill:#f5f5f5,color:#333',
  '  classDef unresolved stroke-dasharray:4 3,stroke:#e65100,fill:#fff3e0,color:#333',
  '  classDef shared stroke:#d32f2f,stroke-width:3px',
  '  classDef note fill:#fffde7,stroke:#bdb76b,color:#333',
];

export const fnShape = (f: FunctionInfo): Shape => (f.entry?.kind === 'isr' ? 'hexagon' : f.entry?.kind === 'task' ? 'stadium' : f.entry?.kind === 'main' ? 'subroutine' : f.isModule ? 'round' : 'box');
export const fnName = (f: FunctionInfo): string => (f.className ? `${f.className}.${f.name}` : f.name);
/** 同じ名前の関数がほかにもあるときはファイル名を添える(static の同名関数) */
export const uniqueName = (m: ProjectModel, f: FunctionInfo): string =>
  Object.values(m.functions).some((x) => x.id !== f.id && fnName(x) === fnName(f)) ? `${fnName(f)}(${f.file.split('/').pop()})` : fnName(f);
export const fnLabel = (f: FunctionInfo): string =>
  `${f.entry?.kind === 'isr' ? '«割り込み»\n' : f.entry?.kind === 'task' ? '«タスク»\n' : ''}${fnName(f)}${f.isModule ? '' : f.isMacro ? '（マクロ）' : '()'}\n${f.file}`;
export const fnNode = (g: Graph, f: FunctionInfo, cls?: string): string => g.node(f.id, fnLabel(f), { shape: fnShape(f), loc: f.loc, cls });

/** 変数・フィールド・ヒープなど、ポインタ解析のノードの表示名 */
export function placeName(m: ProjectModel, node: string): string {
  const root = rootOf(node), f = fieldOf(node);
  const v = m.variables[root];
  const fn = m.functions[root];
  if (fn) return `${fnName(fn)}()`;
  if (!v) return node;
  const owner = v.ownerFunctionId ? `${m.functions[v.ownerFunctionId]?.name}.` : v.className ? `${m.classes[v.className]?.name}.` : '';
  return `${owner}${v.name}${f ? `.${f}` : ''}`;
}
export function placeLoc(m: ProjectModel, node: string): Loc | undefined {
  return m.variables[rootOf(node)]?.loc ?? m.functions[rootOf(node)]?.loc;
}

export interface CallIndex { out: Map<string, CallSite[]>; in: Map<string, CallSite[]>; bySite: Map<string, CallSite[]> }
const cache = new WeakMap<ProjectModel, CallIndex>();
export function callIndex(m: ProjectModel): CallIndex {
  let c = cache.get(m);
  if (c) return c;
  c = { out: new Map(), in: new Map(), bySite: new Map() };
  const push = (map: Map<string, CallSite[]>, k: string, v: CallSite) => { const a = map.get(k); if (a) a.push(v); else map.set(k, [v]); };
  for (const s of m.calls) {
    push(c.out, s.callerId, s);
    push(c.bySite, s.site, s);
    if (s.calleeId) push(c.in, s.calleeId, s);
  }
  for (const a of c.out.values()) a.sort((x, y) => x.order - y.order);
  cache.set(m, c);
  return c;
}

/** ids へたどり着けるすべての呼び出し元(自身を含む) */
export function callersClosure(m: ProjectModel, ids: Iterable<string>): Set<string> {
  const idx = callIndex(m), seen = new Set<string>(ids), queue = [...seen];
  while (queue.length) {
    for (const s of idx.in.get(queue.shift()!) ?? []) if (!seen.has(s.callerId)) { seen.add(s.callerId); queue.push(s.callerId); }
  }
  return seen;
}

/** 割り込み・タスクを登録先へ渡すだけの辺か(登録した側の文脈で動くわけではない) */
export function isRegistration(m: ProjectModel, c: CallSite): boolean {
  const kind = c.calleeId ? m.functions[c.calleeId].entry?.kind : undefined;
  return (c.via === 'callback' && (kind === 'isr' || kind === 'task')) || (c.via === 'functionPointer' && kind === 'task');
}

const contexts = new WeakMap<ProjectModel, Map<string, Set<string>>>();
/** 関数がどの実行文脈(割り込み・タスク・main)から呼ばれるか */
export function contextsOf(m: ProjectModel, fnId: string): Set<string> {
  let map = contexts.get(m);
  if (!map) {
    map = new Map();
    const idx = callIndex(m);
    for (const f of Object.values(m.functions)) {
      if (!f.entry) continue;
      const queue = [f.id], seen = new Set(queue);
      while (queue.length) {
        const cur = queue.shift()!;
        let s = map.get(cur);
        if (!s) map.set(cur, (s = new Set()));
        s.add(`${f.entry.kind}:${f.id}`);
        for (const c of idx.out.get(cur) ?? []) {
          if (!c.calleeId || seen.has(c.calleeId) || isRegistration(m, c)) continue;
          seen.add(c.calleeId);
          queue.push(c.calleeId);
        }
      }
    }
    contexts.set(m, map);
  }
  return map.get(fnId) ?? new Set(['other']);
}

export interface AccessIndex { byVar: Map<string, Access[]>; byFn: Map<string, Access[]>; unresolved: Access[] }
const accessCache = new WeakMap<ProjectModel, AccessIndex>();
export function accessIndex(m: ProjectModel): AccessIndex {
  let c = accessCache.get(m);
  if (c) return c;
  c = { byVar: new Map(), byFn: new Map(), unresolved: [] };
  const push = (map: Map<string, Access[]>, k: string, v: Access) => { const a = map.get(k); if (a) a.push(v); else map.set(k, [v]); };
  for (const a of m.accesses) {
    push(c.byVar, a.variableId, a);
    if (a.functionId) push(c.byFn, a.functionId, a);
    if (a.certainty === 'unresolved') c.unresolved.push(a);
  }
  accessCache.set(m, c);
  return c;
}

export const writes = (a: Access) => a.kind === 'write' || a.kind === 'readwrite';

/** 割り込み・タスクと他の文脈の両方から触られ、書き込みがある変数 */
export function sharedState(m: ProjectModel, variableId: string, accesses: Access[]): string[] {
  const v = m.variables[variableId];
  if (!v || v.scope === 'local' || v.scope === 'param') return [];
  const all = new Set<string>();
  let write = false;
  for (const a of accesses) {
    if (!a.functionId || a.kind === 'address') continue;
    if (writes(a)) write = true;
    contextsOf(m, a.functionId).forEach((c) => all.add(c));
  }
  if (!write || all.size < 2 || ![...all].some((c) => c.startsWith('isr:') || c.startsWith('task:'))) return [];
  return ['共有(競合の可能性)', ...(v.isVolatile || v.isConst ? [] : m.files.some((f) => f === v.file && /\.[ch]$/i.test(f)) ? ['volatile なし'] : [])];
}

export const inScope = (file: string, scope: string | undefined): boolean => !scope || file === scope || file.startsWith(scope.replace(/\/?$/, '/'));
