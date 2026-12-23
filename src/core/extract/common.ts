import type { Node } from '../parser';
import type { AccessKind, Assign, FileFacts, Loc, PExpr, RawCall, Span } from '../model';

export function locOf(file: string, n: Node): Loc {
  return { file, line: n.startPosition.row, col: n.startPosition.column, endLine: n.endPosition.row, endCol: n.endPosition.column };
}
export const spanOf = (from: Node, to: Node = from): Span => [from.startPosition.row, from.startPosition.column, to.endPosition.row, to.endPosition.column];
export function snippet(n: Node | string | null | undefined, max = 60): string {
  if (!n) return '';
  const s = (typeof n === 'string' ? n : n.text).replace(/\s+/g, ' ').trim();
  return s.length > max ? s.slice(0, max - 1) + '…' : s;
}
export const named = (n: Node): Node[] => n.namedChildren.filter((c): c is Node => !!c && c.type !== 'comment');
export const field = (n: Node, name: string): Node | null => n.childForFieldName(name);

export function walkTree(n: Node, visit: (n: Node) => boolean | void): void {
  const stack: Node[] = [n];
  while (stack.length) {
    const cur = stack.pop()!;
    if (visit(cur) === false) continue;
    for (let i = cur.namedChildCount - 1; i >= 0; i--) stack.push(cur.namedChild(i)!);
  }
}

/** 抽出中の状態(現在の関数、ループ/分岐の文脈、文ごとの呼び出し) */
export class Ctx {
  fn = '';
  context: ('loop' | 'branch')[] = [];
  stmtCalls: number[] = [];
  stmtAssigns: Assign[] = [];
  private order = 0;
  private ids = new Set<string>();
  constructor(readonly facts: FileFacts) {}

  uniqueId(base: string, line: number): string {
    let id = base;
    if (this.ids.has(id)) id = `${base}@${line + 1}`;
    for (let i = 2; this.ids.has(id); i++) id = `${base}@${line + 1}.${i}`;
    this.ids.add(id);
    return id;
  }
  loc(n: Node): Loc { return locOf(this.facts.file, n); }
  access(expr: PExpr, kind: AccessKind, n: Node): void {
    if (expr.k === 'var' || expr.k === 'deref' || expr.k === 'member' || expr.k === 'index') {
      this.facts.accesses.push({ fn: this.fn, expr, kind, loc: this.loc(n) });
    }
  }
  assign(lhs: PExpr, rhs: PExpr, n: Node, via: 'assign' | 'init' | 'return' = 'assign'): void {
    this.facts.assigns.push({ fn: this.fn, lhs, rhs, loc: this.loc(n), via });
  }
  call(c: Omit<RawCall, 'fn' | 'order' | 'context' | 'loc'>, n: Node): number {
    const idx = this.facts.calls.length;
    this.facts.calls.push({ ...c, fn: this.fn, order: this.order++, context: [...this.context], loc: this.loc(n) });
    this.stmtCalls.push(idx);
    return idx;
  }
  /** f の間に発生した呼び出しと代入を集める。from〜to は対象の範囲 */
  collect<T>(f: () => T, from?: Node | null, to?: Node | null): { value: T; calls: number[]; assigns: Assign[]; at?: Span } {
    const [c, a] = [this.stmtCalls, this.stmtAssigns];
    this.stmtCalls = [];
    this.stmtAssigns = [];
    try {
      const value = f();
      return { value, calls: this.stmtCalls, assigns: this.stmtAssigns, at: from ? spanOf(from, to ?? from) : undefined };
    } finally {
      this.stmtCalls = c;
      this.stmtAssigns = a;
    }
  }
  inContext<T>(kind: 'loop' | 'branch', f: () => T): T {
    this.context.push(kind);
    try { return f(); } finally { this.context.pop(); }
  }
}

export const union = (...es: PExpr[]): PExpr => {
  const r = es.filter((e) => e.k !== 'none' && e.k !== 'int');
  return r.length === 0 ? { k: 'none' } : r.length === 1 ? r[0] : { k: 'union', es: r };
};
