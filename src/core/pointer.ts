/**
 * C のポインタ解析(Andersen 型・フロー/文脈非依存)。
 * ノード = 変数 id / フィールド `変数::名前` / ヒープ・固定アドレスの擬似変数 / 関数 id。
 */
import type { FileFacts, FunctionInfo, Loc, PExpr, PtrEdge, RawCall, VariableInfo, FieldInfo } from './model';
import type { Symbols } from './symbols';

/** overflow: 候補が多すぎて一部を落とした */
export interface Value { targets: Map<string, { src?: string; kind: PtrEdge['kind'] }>; unknown: boolean; overflow?: boolean }
export interface Place { locs: Set<string>; unknown: boolean; overflow?: boolean }
export interface CallTargets { ids: string[]; via: 'direct' | 'functionPointer'; unknown: boolean; overflow?: boolean }

const DEPTH = 4;
/** 1つのポインタが持つ指し先の上限(超えた分は省略して「未解決」を併記する) */
export const MAX_TARGETS = 64;
const MAX_SOURCES = 8;
const MAX_PATH = 32;
export const rootOf = (node: string): string => { const i = node.indexOf('::'); return i < 0 ? node : node.slice(0, i); };
export const fieldOf = (node: string): string | undefined => { const i = node.indexOf('::'); return i < 0 ? undefined : node.slice(i + 2).replace(/::/g, '.'); };
const empty = (unknown = false): Value => ({ targets: new Map(), unknown });

export class PointerAnalysis {
  private pts = new Map<string, Map<string, { src?: string; kind: PtrEdge['kind']; loc: Loc }[]>>();
  private unknown = new Set<string>();
  private fields = new Map<string, Set<string>>();
  private heapTypes = new Map<string, string>();
  private overflow = new Set<string>();
  /** ノード → それを読んだ文。値が変わった文だけを評価し直す */
  private readers = new Map<string, Set<number>>();
  private queue: number[] = [];
  private queued = new Set<number>();
  private current = -1;
  private names = new Map<string, { vars: string[]; fns: string[]; alias: boolean }>();
  /** 打ち切った(評価回数の上限に達した) */
  incomplete = false;
  get truncatedPointers(): number { return this.overflow.size; }

  private read(key: string): void {
    if (this.current < 0) return;
    let s = this.readers.get(key);
    if (!s) this.readers.set(key, (s = new Set()));
    s.add(this.current);
  }
  private notify(key: string): void {
    for (const i of this.readers.get(key) ?? []) if (!this.queued.has(i)) { this.queued.add(i); this.queue.push(i); }
  }

  constructor(
    private files: FileFacts[],
    private symbols: Symbols,
    private variables: Record<string, VariableInfo>,
    private functions: Record<string, FunctionInfo>,
    private structs: Map<string, FieldInfo[]>,
    private typeAliases: Map<string, string>,
    private externalOk: (name: string) => boolean,
  ) {}

  // ---- 型 ----
  private structOf(typeName?: string): FieldInfo[] | undefined {
    for (let i = 0; typeName && i < 8; i++) {
      const s = this.structs.get(typeName);
      if (s) return s;
      typeName = this.typeAliases.get(typeName)?.replace('<ptr>', '');
    }
    return undefined;
  }
  typeOfNode(node: string): { typeName?: string; isArray?: boolean; isPointer?: boolean } {
    const parts = node.split('::');
    const v = this.variables[parts[0]];
    let cur: { typeName?: string; isArray?: boolean; isPointer?: boolean } = v
      ? { typeName: v.typeName ?? this.heapTypes.get(parts[0]), isArray: v.isArray || this.typeAliases.get(v.typeName ?? '') === '<array>', isPointer: v.isPointer }
      : { typeName: this.heapTypes.get(parts[0]) };
    for (const p of parts.slice(1)) cur = this.structOf(cur.typeName)?.find((f) => f.name === p) ?? {};
    return cur;
  }

  // ---- 名前 ----
  /** 式中の識別子を、変数の id(複数あり得る)か関数の id にする */
  resolveName(file: string, e: { name: string; id?: string }): { vars: string[]; fns: string[]; alias: boolean } {
    const key = `${file}\n${e.name}\n${e.id ?? ''}`;
    let r = this.names.get(key);
    if (!r) this.names.set(key, (r = this.lookupName(file, e)));
    return r;
  }
  private lookupName(file: string, e: { name: string; id?: string }): { vars: string[]; fns: string[]; alias: boolean } {
    let id = e.id;
    let name = e.name;
    if (id) {
      if (!id.includes('#extern:')) return { vars: [id], fns: [], alias: false };
      id = undefined;
    }
    let alias = false;
    for (let i = 0; i < 4; i++) {
      const r = this.symbols.variables(file, name);
      const a = r.items[0]?.aliasOf;
      if (!a) {
        if (r.items.length) return { vars: r.items.map((v) => v.id), fns: [], alias };
        break;
      }
      name = a;
      alias = true;
    }
    const fns = this.symbols.functions(file, name).items.map((f) => f.id);
    if (fns.length) return { vars: [], fns, alias };
    const pseudo = `extern:${name}`;
    return { vars: this.variables[pseudo] ? [pseudo] : [], fns: [], alias };
  }

  // ---- 評価 ----
  lval(file: string, e: PExpr, depth = 0): Place {
    const out: Place = { locs: new Set(), unknown: false };
    if (depth > 16) return out;
    switch (e.k) {
      case 'var': this.resolveName(file, e).vars.forEach((v) => out.locs.add(v)); break;
      case 'deref': {
        const v = this.rval(file, e.e, depth + 1);
        out.unknown = v.unknown;
        out.overflow = v.overflow;
        for (const t of v.targets.keys()) if (!this.functions[t]) out.locs.add(t);
        break;
      }
      case 'member': {
        const b = this.lval(file, e.e, depth + 1);
        out.unknown = b.unknown;
        out.overflow = b.overflow;
        for (const l of b.locs) {
          if (l.split('::').length > DEPTH) { out.locs.add(l); continue; }
          out.locs.add(`${l}::${e.name}`);
          this.addField(l, e.name);
        }
        break;
      }
      case 'index': {
        const b = this.lval(file, e.e, depth + 1);
        const arrays = [...b.locs].filter((l) => this.typeOfNode(l).isArray);
        if (b.locs.size && arrays.length === b.locs.size) return b;
        const v = this.rval(file, e.e, depth + 1);
        out.unknown = v.unknown || b.unknown;
        out.overflow = v.overflow || b.overflow;
        for (const t of v.targets.keys()) if (!this.functions[t]) out.locs.add(t);
        break;
      }
      default: {
        const v = this.rval(file, e, depth + 1);
        out.unknown = v.unknown;
        out.overflow = v.overflow;
        v.targets.forEach((_, t) => out.locs.add(t));
      }
    }
    return out;
  }

  private viaPointer(file: string, e: PExpr): string | undefined {
    let p = e;
    while (p.k === 'member' && p.e.k !== 'deref') p = p.e;
    const base = p.k === 'member' ? (p.e as { e: PExpr }).e : p.k === 'deref' || p.k === 'index' ? p.e : undefined;
    if (base?.k !== 'var') return undefined;
    return this.resolveName(file, base).vars.find((v) => !this.typeOfNode(v).isArray && this.pts.has(v));
  }

  private addField(node: string, name: string): void {
    let s = this.fields.get(node);
    if (!s) this.fields.set(node, (s = new Set()));
    if (s.has(name)) return;
    s.add(name);
    this.notify(`fields:${node}`);
  }

  /** ノードに入っている値(指し先) */
  private content(node: string, out: Value, kind: PtrEdge['kind']): void {
    this.read(node);
    for (const t of this.pts.get(node)?.keys() ?? []) if (!out.targets.has(t)) out.targets.set(t, { src: node, kind });
    if (this.overflow.has(node)) out.overflow = true;
    if (this.unknown.has(node)) out.unknown = true;
  }

  rval(file: string, e: PExpr, depth = 0): Value {
    const out = empty();
    if (depth > 16) return out;
    switch (e.k) {
      case 'var': {
        const r = this.resolveName(file, e);
        r.fns.forEach((f) => out.targets.set(f, { kind: 'address' }));
        for (const v of r.vars) {
          if (this.typeOfNode(v).isArray) out.targets.set(v, { kind: 'address' });
          else this.content(v, out, 'assign');
        }
        // 定義のない名前(定数マクロは除く)は未知の値
        if (!r.fns.length && !r.vars.length && !this.externalOk(e.name)) out.unknown = true;
        break;
      }
      case 'addr': {
        if (e.e.k === 'var') {
          const r = this.resolveName(file, e.e);
          r.fns.forEach((f) => out.targets.set(f, { kind: 'address' }));
          r.vars.forEach((v) => out.targets.set(v, { kind: 'address' }));
          if (!r.fns.length && !r.vars.length) out.unknown = true;
          break;
        }
        const p = this.lval(file, e.e, depth + 1);
        // &out->f のように他のポインタを経由したアドレスは、そのポインタを経路に残す
        const via = this.viaPointer(file, e.e);
        p.locs.forEach((l) => out.targets.set(l, { src: via, kind: 'address' }));
        out.unknown = p.unknown;
        out.overflow = p.overflow;
        break;
      }
      case 'deref': case 'member': case 'index': {
        // *fp (fp が関数を指す) は関数そのもの
        if (e.k === 'deref') {
          const inner = this.rval(file, e.e, depth + 1);
          for (const [t, info] of inner.targets) if (this.functions[t]) out.targets.set(t, info);
          if (inner.unknown) out.unknown = true;
          if (inner.overflow) out.overflow = true;
        }
        const p = this.lval(file, e, depth + 1);
        if (p.unknown) out.unknown = true;
        if (p.overflow) out.overflow = true;
        for (const l of p.locs) {
          if (this.typeOfNode(l).isArray && e.k === 'member') out.targets.set(l, { kind: 'address' });
          else this.content(l, out, 'load');
        }
        break;
      }
      case 'int': {
        if (/^0x[0-9a-f]+/i.test(e.text) && Number(e.text.replace(/[uUlL]+$/, '')) > 0xff) out.targets.set(`addr@${e.text.replace(/[uUlL]+$/, '')}`, { kind: 'address' });
        break;
      }
      case 'heap': out.targets.set(`heap@${file}:${e.line + 1}`, { kind: 'address' }); break;
      case 'union':
        for (const x of e.es) this.merge(out, this.rval(file, x, depth + 1));
        break;
      case 'call': {
        const call = this.files.length ? this.currentCalls.get(file)?.[e.call] : undefined;
        if (!call) return empty(true);
        const t = this.callTargets(file, call);
        if (!t.ids.length) out.unknown = true;
        if (t.overflow) out.overflow = true;
        for (const id of t.ids) this.content(`${id}.<ret>`, out, 'return');
        break;
      }
      default: break;
    }
    return out;
  }

  private merge(a: Value, b: Value): void {
    b.targets.forEach((v, k) => { if (!a.targets.has(k)) a.targets.set(k, v); });
    a.unknown ||= b.unknown;
    a.overflow ||= b.overflow;
  }

  private currentCalls = new Map<string, RawCall[]>();

  callTargets(file: string, call: RawCall): CallTargets {
    const c = call.callee;
    if (c.k === 'var') {
      const r = this.resolveName(file, c);
      if (r.fns.length) return { ids: r.fns, via: 'direct', unknown: false };
      if (!r.vars.length) return { ids: [], via: 'direct', unknown: true };
    }
    const v = this.rval(file, c);
    const ids = [...v.targets.keys()].filter((t) => this.functions[t]);
    return { ids: ids.slice(0, MAX_TARGETS), via: 'functionPointer', unknown: v.unknown, overflow: v.overflow || ids.length > MAX_TARGETS };
  }

  // ---- 制約の適用 ----
  private add(node: string, target: string, info: { src?: string; kind: PtrEdge['kind'] }, loc: Loc): void {
    let m = this.pts.get(node);
    if (!m) this.pts.set(node, (m = new Map()));
    if (info.src === node) return;
    let list = m.get(target);
    if (!list) {
      if (m.size >= MAX_TARGETS) return this.overflowed(node);
      m.set(target, (list = []));
      this.notify(node);
    }
    if (list.length < MAX_SOURCES && !list.some((p) => p.src === info.src)) list.push({ src: info.src, kind: info.kind, loc });
  }
  private overflowed(node: string): void {
    if (!this.overflow.has(node)) { this.overflow.add(node); this.notify(node); }
  }
  private taint(node: string): void {
    if (!this.unknown.has(node)) { this.unknown.add(node); this.notify(node); }
  }

  private flow(file: string, to: Place, value: Value, loc: Loc, kind: PtrEdge['kind']): void {
    for (const l of to.locs) {
      for (const [t, info] of value.targets) this.add(l, t, { src: info.src, kind }, loc);
      if (value.unknown) this.taint(l);
      if (value.overflow) this.overflowed(l);
      const type = this.typeOfNode(l);
      if (type.typeName) for (const t of value.targets.keys()) if (t.startsWith('heap@') && !this.heapTypes.has(t)) { this.heapTypes.set(t, type.typeName); this.notify(t); }
    }
  }

  private assignExpr(file: string, to: Place, rhs: PExpr, loc: Loc, kind: PtrEdge['kind']): void {
    if (rhs.k === 'list') {
      for (const l of to.locs) this.initList(file, l, rhs, loc);
      return;
    }
    this.flow(file, to, this.rval(file, rhs), loc, kind);
    // 構造体の値コピーはフィールドごとに流す
    if (rhs.k === 'var' || rhs.k === 'deref' || rhs.k === 'member' || rhs.k === 'index') {
      for (const dst of to.locs) {
        const t = this.typeOfNode(dst);
        if (t.isPointer || !this.structOf(t.typeName)) continue;
        for (const src of this.lval(file, rhs).locs) this.copyFields(src, dst, loc, 0);
      }
    }
  }
  private copyFields(src: string, dst: string, loc: Loc, depth: number): void {
    if (src === dst || depth > DEPTH) return;
    this.read(`fields:${src}`);
    for (const f of this.fields.get(src) ?? []) {
      this.read(`${src}::${f}`);
      if (this.overflow.has(`${src}::${f}`)) this.overflowed(`${dst}::${f}`);
      const s = `${src}::${f}`, d = `${dst}::${f}`;
      this.addField(dst, f);
      for (const t of this.pts.get(s)?.keys() ?? []) this.add(d, t, { src: s, kind: 'assign' }, loc);
      if (this.unknown.has(s)) this.taint(d);
      this.copyFields(s, d, loc, depth + 1);
    }
  }

  private initList(file: string, node: string, list: Extract<PExpr, { k: 'list' }>, loc: Loc, elementOfArray = false): void {
    const type = this.typeOfNode(node);
    const struct = type.isPointer && !type.isArray ? undefined : this.structOf(type.typeName);
    if (type.isArray && !elementOfArray) {
      for (const item of list.items) {
        if (item.value.k === 'list') this.initList(file, node, item.value, loc, true);
        else this.flow(file, { locs: new Set([node]), unknown: false }, this.rval(file, item.value), loc, 'init');
      }
      return;
    }
    list.items.forEach((item, i) => {
      const name = item.field ?? struct?.[i]?.name;
      const child = struct && name ? `${node}::${name}` : node;
      if (struct && name) this.addField(node, name);
      if (item.value.k === 'list') this.initList(file, child, item.value, loc);
      else this.flow(file, { locs: new Set([child]), unknown: false }, this.rval(file, item.value), loc, 'init');
    });
  }

  solve(): void {
    for (const f of this.files) this.currentCalls.set(f.file, f.calls);
    const called = new Set<string>();
    const escaped = new Set<string>();
    const tasks: (() => void)[] = [];
    for (const f of this.files) {
      for (const a of f.assigns) {
        tasks.push(() => {
          const ret = a.lhs.k === 'var' && a.lhs.id?.endsWith('.<ret>');
          const to = ret ? { locs: new Set([(a.lhs as { id: string }).id]), unknown: false } : this.lval(f.file, a.lhs);
          this.assignExpr(f.file, to, a.rhs, a.loc, a.via === 'init' ? 'init' : a.via === 'return' ? 'return' : to.locs.size && a.lhs.k !== 'var' ? 'store' : 'assign');
        });
      }
      for (const c of f.calls) {
        tasks.push(() => {
          const t = this.callTargets(f.file, c);
          for (const id of t.ids) {
            called.add(id);
            const params = this.paramsOf(id);
            c.args.forEach((arg, i) => { if (params[i]) this.assignExpr(f.file, { locs: new Set([params[i]]), unknown: false }, arg, c.loc, 'arg'); });
          }
          if (t.ids.length) return;
          // 外部関数: &p を渡すと中で書き換わる可能性があり、関数を渡すと外から呼ばれる
          for (const arg of c.args) {
            if (arg.k === 'addr') for (const l of this.lval(f.file, arg.e).locs) { if (this.typeOfNode(l).isPointer) this.taint(l); }
            for (const x of this.rval(f.file, arg).targets.keys()) if (this.functions[x]) escaped.add(x);
          }
        });
      }
    }
    tasks.forEach((_, i) => { this.queue.push(i); this.queued.add(i); });
    const budget = tasks.length * 200 + 10000;
    let steps = 0, head = 0;
    const drain = () => {
      while (head < this.queue.length) {
        if (++steps > budget) { this.incomplete = true; return; }
        const i = this.queue[head++];
        this.queued.delete(i);
        this.current = i;
        tasks[i]();
      }
      this.current = -1;
      this.queue = [];
      head = 0;
    };
    drain();
    // 呼び出し元が分からない関数の引数は、外から何が来るか分からない
    for (const fn of Object.values(this.functions)) {
      if (called.has(fn.id) && !escaped.has(fn.id)) continue;
      for (const p of this.paramsOf(fn.id)) if (p) this.taint(p);
    }
    for (const v of Object.values(this.variables)) if (v.isPseudo && v.isPointer) this.taint(v.id);
    drain();
    this.current = -1;
  }

  private params?: Map<string, string[]>;
  private paramsOf(fnId: string): string[] {
    if (!this.params) {
      this.params = new Map();
      for (const v of Object.values(this.variables)) {
        if (v.scope !== 'param' || !v.ownerFunctionId) continue;
        let a = this.params.get(v.ownerFunctionId);
        if (!a) this.params.set(v.ownerFunctionId, (a = []));
        a[v.paramIndex ?? a.length] = v.id;
      }
    }
    return this.params.get(fnId) ?? [];
  }

  // ---- 結果 ----
  pointsTo(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [node, m] of this.pts) if (!node.endsWith('.<ret>')) out[node] = [...m.keys()].sort();
    return out;
  }
  unknownNodes(): Set<string> { return this.unknown; }

  edges(): PtrEdge[] {
    const seen = new Set<string>();
    const out: PtrEdge[] = [];
    for (const [node, m] of this.pts) {
      for (const [target, list] of m) {
        for (const p of list) {
          const from = p.src ?? target;
          const key = `${from}\n${node}\n${p.kind}`;
          if (seen.has(key)) continue;
          seen.add(key);
          // 指し先から直接伸びる辺は「アドレス取得」(引数渡し・初期化はその種類を残す)
          out.push({ from, to: node, kind: !p.src && p.kind !== 'arg' && p.kind !== 'init' ? 'address' : p.kind, loc: p.loc });
        }
      }
    }
    return out;
  }

  /** 指し先 target が pointer に届くまでの経路 [target, ..., pointer] */
  path(pointer: string, target: string): string[] {
    const seen = new Set<string>([pointer]);
    const queue: { chain: string[]; want: string }[] = [{ chain: [pointer], want: target }];
    while (queue.length) {
      const { chain, want } = queue.shift()!;
      for (const prov of this.pts.get(chain[0])?.get(want) ?? []) {
        // 長い経路は、参照に近い側を残して切り詰める
        if (!prov.src || chain.length >= MAX_PATH) return [target, ...chain];
        if (seen.has(prov.src)) continue;
        seen.add(prov.src);
        // &p->f で作った指し先は、元のポインタでは f を除いた形になっている
        let w = want;
        while (!this.pts.get(prov.src)?.has(w) && w.includes('::')) w = w.slice(0, w.lastIndexOf('::'));
        queue.push({ chain: [prov.src, ...chain], want: w });
      }
    }
    return [target, pointer];
  }
}
