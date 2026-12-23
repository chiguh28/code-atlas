/** FileFacts[] → ProjectModel(名前解決・呼び出し・変数アクセス) */
import type { Access, AccessKind, CallSite, ClassInfo, FieldInfo, FileFacts, FunctionInfo, Loc, PExpr, ProjectModel, RawCall, VariableInfo, Certainty, Dependency } from './model';
import { Symbols } from './symbols';
import { PointerAnalysis, rootOf, fieldOf, MAX_TARGETS } from './pointer';
import { globToRegExp } from './glob';

export interface LinkOptions { isrPatterns?: string[]; taskCreators?: string[] }
const DEFAULT_ISR = ['*_IRQHandler', '*_Handler', '*_ISR', 'isr_*'];
const DEFAULT_TASK_CREATORS = ['xTaskCreate', 'xTaskCreateStatic', 'xTaskCreatePinnedToCore', 'osThreadNew', 'osThreadCreate', 'tx_thread_create', 'OSTaskCreate', 'pthread_create'];
/** 引数を書き換える標準関数 */
const LIBC_WRITES: Record<string, { write: number[]; read: number[] }> = {
  memcpy: { write: [0], read: [1] }, memmove: { write: [0], read: [1] }, memset: { write: [0], read: [] },
  strcpy: { write: [0], read: [1] }, strncpy: { write: [0], read: [1] }, strcat: { write: [0], read: [1] }, strncat: { write: [0], read: [1] },
  sprintf: { write: [0], read: [] }, snprintf: { write: [0], read: [] }, memcmp: { write: [], read: [0, 1] },
};
/** ポインタ解析での扱い。ここに無い外部関数は、渡した先を何でも書き換え得るとする(memset の 0 埋めは書き換え扱いにしない) */
const EXTERNAL_EFFECTS: Record<string, { writes: number[] }> = Object.fromEntries([
  ...Object.entries(LIBC_WRITES).map(([n, e]) => [n, { writes: n === 'memset' ? [] : e.write }]),
  ...['printf', 'fprintf', 'puts', 'strlen', 'strcmp', 'strncmp', 'free'].map((n) => [n, { writes: [] }]),
]);

export function exprText(e: PExpr): string {
  switch (e.k) {
    case 'var': return e.name;
    case 'deref': return `*${exprText(e.e)}`;
    case 'addr': return `&${exprText(e.e)}`;
    case 'member': return e.e.k === 'deref' ? `${exprText(e.e.e)}->${e.name}` : `${exprText(e.e)}.${e.name}`;
    case 'index': return `${exprText(e.e)}[]`;
    case 'int': return e.text;
    case 'call': return '呼び出し結果';
    case 'union': return e.es.map(exprText).join('|');
    default: return '?';
  }
}
const baseVar = (e: PExpr): Extract<PExpr, { k: 'var' }> | undefined =>
  e.k === 'var' ? e : e.k === 'deref' || e.k === 'member' || e.k === 'index' || e.k === 'addr' ? baseVar(e.e) : e.k === 'union' ? baseVar(e.es[0]) : undefined;

interface Ref { kind: 'var' | 'fn' | 'class' | 'module' | 'self' | 'super' | 'external' | 'none'; ids: string[]; files?: string[]; field?: string; certainty: 'certain' | 'possible' }
const ref = (kind: Ref['kind'], ids: string[] = [], certainty: Ref['certainty'] = 'certain'): Ref => ({ kind, ids, certainty });

class Linker {
  private model: ProjectModel = { files: [], functions: {}, variables: {}, classes: {}, calls: [], accesses: [], ptrEdges: [], pointsTo: {}, deps: [], flows: {}, enumConstants: [], warnings: [], failures: [] };
  private symbols: Symbols;
  private fieldVars = new Map<string, string>();
  private methodsByName = new Map<string, string[]>();
  private macroNames = new Set<string>();
  private accessKeys = new Set<string>();

  constructor(private facts: FileFacts[], private opts: LinkOptions) {
    this.symbols = new Symbols(facts);
    const enums = new Set<string>();
    for (const f of facts) {
      this.model.files.push(f.file);
      for (const fn of f.functions) {
        this.model.functions[fn.id] = { ...fn, entry: fn.entry };
        if (fn.className) this.push(this.methodsByName, fn.name, fn.id);
      }
      for (const v of f.variables) {
        if (v.isExtern) continue;
        this.model.variables[v.id] = { ...v };
        if (v.scope === 'field') this.fieldVars.set(`${v.className}\n${v.name}`, v.id);
      }
      for (const c of f.classes) this.model.classes[c.id] = c;
      for (const m of f.macros) this.macroNames.add(m.name);
      Object.assign(this.model.flows, f.flows);
      f.enumConstants.forEach((e) => enums.add(e));
      this.model.warnings.push(...f.warnings);
    }
    this.model.enumConstants = [...enums];
    this.mergeInheritedFields();
    // 定義のない extern 変数は、名前ごとの外部変数にする
    for (const f of facts) for (const v of f.variables) {
      if (v.isExtern && !this.symbols.variables(f.file, v.name).items.length) {
        this.model.variables[`extern:${v.name}`] ??= { ...v, id: `extern:${v.name}`, scope: 'global', isPseudo: true };
      }
    }
  }

  /** Python/JS/TS: 派生クラスの self.n / this.n は、基底が n を持つなら同じ変数 */
  private mergeInheritedFields(): void {
    const own = new Map(this.fieldVars);
    for (const [key, id] of own) {
      const [classId, name] = key.split('\n');
      const base = this.classChain(classId).slice(1).reverse().map((c) => own.get(`${c.id}\n${name}`)).find((x) => x && x !== id);
      if (!base) continue;
      const from = this.model.variables[id], to = this.model.variables[base];
      to.typeName ??= from.typeName;
      this.fieldVars.delete(key);
      delete this.model.variables[id];
    }
  }

  private push(m: Map<string, string[]>, k: string, v: string): void {
    const a = m.get(k);
    if (a) a.push(v);
    else m.set(k, [v]);
  }

  private addAccess(a: Access): void {
    const key = `${a.variableId}|${a.functionId}|${a.kind}|${a.via}|${a.loc.file}:${a.loc.line}:${a.loc.col}|${a.field ?? ''}`;
    if (this.accessKeys.has(key)) return;
    this.accessKeys.add(key);
    this.model.accesses.push(a);
  }

  // ---------------- C ----------------
  private linkC(files: FileFacts[]): void {
    const enums = new Set(this.model.enumConstants);
    const constantName = (n: string) => enums.has(n) || this.macroNames.has(n) || /^[A-Z0-9_]+$/.test(n);
    // ヘッダがワークスペースに無い変数(デバイスレジスタなど)は、書き込みがあれば擬似変数にする
    for (const f of files) {
      for (const a of f.accesses) {
        if (a.kind !== 'write' && a.kind !== 'readwrite') continue;
        const v = baseVar(a.expr);
        if (!v || v.id || enums.has(v.name) || this.macroNames.has(v.name)) continue;
        if (this.symbols.variables(f.file, v.name).items.length || this.symbols.functions(f.file, v.name).items.length) continue;
        this.model.variables[`extern:${v.name}`] ??= {
          id: `extern:${v.name}`, name: v.name, file: f.file, loc: a.loc, scope: /^[A-Z0-9_]+$/.test(v.name) ? 'register' : 'global',
          isVolatile: false, isPointer: a.expr.k !== 'var', isPseudo: true, type: '(宣言がワークスペースにありません)',
        };
      }
    }
    const structs = new Map<string, FieldInfo[]>();
    const aliases = new Map<string, string>();
    for (const f of files) {
      for (const c of f.classes) if (c.kind !== 'enum') structs.set(c.name, c.fields);
      for (const [k, v] of Object.entries(f.typeAliases)) aliases.set(k, v);
    }
    const pa = new PointerAnalysis(files, this.symbols, this.model.variables, this.model.functions, structs, aliases, constantName);
    pa.solve(EXTERNAL_EFFECTS);
    if (pa.incomplete) this.model.warnings.push('ポインタ解析が反復上限に達しました。結果が不完全な可能性があります');
    if (pa.truncatedPointers) this.model.warnings.push(`指し先の候補が ${MAX_TARGETS} 件を超えるポインタが ${pa.truncatedPointers} 件あります。超えた分は省略し、該当する参照には「未解決」を併記します`);

    for (const f of files) {
      for (const a of f.accesses) this.cAccess(pa, f.file, a.fn, a.expr, a.kind, a.loc);
      f.calls.forEach((c, i) => this.cCall(pa, f.file, c, i));
    }

    // ヒープ・固定アドレスの擬似変数
    const pseudo = (node: string, loc: Loc) => {
      const id = rootOf(node);
      if (this.model.variables[id] || this.model.functions[id]) return;
      if (id.startsWith('heap@')) this.model.variables[id] = { id, name: `ヒープ ${id.slice(5)}`, file: loc.file, loc, scope: 'global', isVolatile: false, isPointer: false, isPseudo: true };
      else if (id.startsWith('addr@')) this.model.variables[id] = { id, name: `固定アドレス ${id.slice(5)}`, file: loc.file, loc, scope: 'register', isVolatile: true, isPointer: false, isPseudo: true, fixedAddress: id.slice(5) };
    };
    this.model.ptrEdges = pa.edges();
    for (const e of this.model.ptrEdges) { pseudo(e.from, e.loc); pseudo(e.to, e.loc); }
    for (const a of this.model.accesses) if (!a.variableId.startsWith('unresolved:')) pseudo(a.variableId, a.loc);
    this.model.pointsTo = pa.pointsTo();

    const unresolved = this.model.accesses.filter((a) => a.certainty === 'unresolved').length;
    if (unresolved) this.model.warnings.push(`行き先が未解決のポインタアクセスが ${unresolved} 件あります(ポインタ参照図・読み書き図に「未解決」として表示)`);
    this.macroWarnings(files);
  }

  private macroWarnings(files: FileFacts[]): void {
    const globals = new Set(Object.values(this.model.variables).filter((v) => v.scope === 'global' || v.scope === 'fileStatic' || v.scope === 'register').map((v) => v.name));
    for (const f of files) for (const m of f.macros) {
      const hit = [...new Set(m.body.match(/[A-Za-z_]\w*/g) ?? [])].filter((n) => globals.has(n));
      if (hit.length) this.model.warnings.push(`${f.file}: 関数形式マクロ ${m.name} は展開しないため、中で参照する ${hit.join(', ')} は読み書き図に出ません`);
    }
  }

  private cDirect(pa: PointerAnalysis, file: string, e: PExpr): { ids: string[]; field?: string; macro: boolean } | undefined {
    switch (e.k) {
      case 'var': {
        const r = pa.resolveName(file, e);
        return { ids: r.vars, macro: r.alias };
      }
      case 'member': {
        if (e.e.k === 'deref') {
          if (e.e.e.k !== 'var') return undefined;
          const r = pa.resolveName(file, e.e.e);
          return r.vars.length && r.vars.every((v) => this.model.variables[v]?.isRegisterBase) ? { ids: r.vars, field: e.name, macro: true } : undefined;
        }
        const d = this.cDirect(pa, file, e.e);
        return d && { ...d, field: d.field ? `${d.field}.${e.name}` : e.name };
      }
      case 'index': {
        const locs = [...pa.lval(file, e.e).locs];
        return locs.length && locs.every((l) => pa.typeOfNode(l).isArray) ? this.cDirect(pa, file, e.e) : undefined;
      }
      case 'deref': {
        if (e.e.k === 'addr') return this.cDirect(pa, file, e.e.e);
        const d = e.e.k === 'var' || e.e.k === 'member' ? this.cDirect(pa, file, e.e) : undefined;
        if (!d?.ids.length) return undefined;
        const locs = [...pa.lval(file, e.e).locs];
        return locs.length && locs.every((l) => pa.typeOfNode(l).isArray) ? d : undefined;
      }
      default: return undefined;
    }
  }

  private cAccess(pa: PointerAnalysis, file: string, fn: string, expr: PExpr, kind: AccessKind, loc: Loc): void {
    const functionId = fn || undefined;
    const direct = this.cDirect(pa, file, expr);
    if (direct) {
      for (const id of direct.ids) {
        const v = this.model.variables[id];
        if (!v) continue;
        const isArray = expr.k === 'var' && v.isArray;
        this.addAccess({
          variableId: id, functionId, kind: isArray && kind === 'read' ? 'address' : kind,
          via: direct.macro || v.fixedAddress ? 'macro' : 'direct', certainty: direct.ids.length > 1 ? 'possible' : 'certain', loc, field: direct.field,
        });
      }
      return;
    }
    if (expr.k !== 'deref' && expr.k !== 'member' && expr.k !== 'index') return;
    // ポインタ経由
    let p: PExpr = expr;
    while (p.k === 'member' && p.e.k !== 'deref') p = p.e;
    const pointer: PExpr = p.k === 'member' ? (p.e as { e: PExpr }).e : p.k === 'deref' || p.k === 'index' ? p.e : p;
    if (expr.k === 'index' && expr.e.k === 'var') this.cAccess(pa, file, fn, expr.e, 'read', loc);
    const bases = [...pa.lval(file, pointer).locs];
    const place = pa.lval(file, expr);
    const locs = [...place.locs].filter((l) => !this.model.functions[rootOf(l)]);
    if (!locs.length) {
      // 関数ポインタの読み出し (*fp) は呼び出し側で扱う
      if ([...pa.rval(file, pointer).targets.keys()].some((t) => this.model.functions[t])) return;
      this.addAccess({ variableId: `unresolved:${exprText(expr)}`, functionId, kind, via: 'pointer', certainty: 'unresolved', loc, pointerPath: bases });
      return;
    }
    const certainty: Certainty = locs.length === 1 && !place.unknown && !place.overflow ? 'certain' : 'possible';
    if (place.overflow) this.addAccess({ variableId: `unresolved:${exprText(expr)}(ほかの候補)`, functionId, kind, via: 'pointer', certainty: 'unresolved', loc, pointerPath: bases });
    for (const l of locs) {
      const base = bases.find((b) => this.pointsOf(pa, b, l)) ?? bases[0];
      const target = base ? this.pointsOf(pa, base, l) : undefined;
      this.addAccess({
        variableId: rootOf(l), field: fieldOf(l), functionId, kind, via: 'pointer', certainty, loc,
        pointerPath: base ? pa.path(base, target ?? l) : undefined,
      });
    }
  }
  private pointsCache?: Record<string, string[]>;
  private pointsOf(pa: PointerAnalysis, pointer: string, loc: string): string | undefined {
    this.pointsCache ??= pa.pointsTo();
    return this.pointsCache[pointer]?.filter((t) => loc === t || loc.startsWith(t + '::')).sort((a, b) => b.length - a.length)[0];
  }

  private cCall(pa: PointerAnalysis, file: string, c: RawCall, index: number): void {
    const t = pa.callTargets(file, c);
    const base = { callerId: c.fn, loc: c.loc, order: c.order, context: c.context, site: `${file}:${index}`, calleeText: c.name, args: c.argAt };
    const isPointer = t.via === 'functionPointer' || c.callee.k !== 'var';
    if (t.ids.length) {
      const certainty: Certainty = t.ids.length === 1 && !t.unknown && !t.overflow ? 'certain' : 'possible';
      for (const calleeId of t.ids) this.model.calls.push({ ...base, calleeId, via: isPointer ? 'functionPointer' : 'direct', certainty });
      if (t.overflow) this.model.calls.push({ ...base, calleeText: `${c.name}(ほかの候補)`, via: 'functionPointer', certainty: 'unresolved' });
    } else {
      this.model.calls.push({ ...base, via: isPointer ? 'functionPointer' : 'direct', certainty: 'unresolved' });
    }
    const name = c.callee.k === 'var' ? c.callee.name : '';
    const creator = this.taskCreator(name);
    if (creator) {
      const args = creator.pos !== undefined ? [c.args[creator.pos]] : c.args;
      for (const arg of args) {
        if (!arg) continue;
        // osThreadCreate(osThread(name), ...) のような入れ子のマクロも見る
        const nested = arg.k === 'call' ? this.facts.find((f) => f.file === file)!.calls[arg.call]?.args ?? [] : [arg];
        const fns = nested.flatMap((x) => [...pa.rval(file, x).targets.keys()]).filter((x) => this.model.functions[x]);
        if (fns.length) {
          for (const id of fns) this.model.functions[id].entry = { kind: 'task', label: `タスク ${this.model.functions[id].name}` };
          break;
        }
      }
    } else if (!t.ids.length) {
      for (const arg of c.args) {
        for (const id of pa.rval(file, arg).targets.keys()) {
          if (this.model.functions[id]) this.model.calls.push({ ...base, calleeId: id, calleeText: this.model.functions[id].name, via: 'callback', certainty: 'possible' });
        }
      }
    }
    const libc = !t.ids.length ? LIBC_WRITES[name] : undefined;
    if (libc) {
      for (const [list, kind] of [[libc.write, 'write'], [libc.read, 'read']] as const) {
        for (const i of list) {
          const a = c.args[i];
          if (!a || a.k === 'none' || a.k === 'int' || a.k === 'call' || a.k === 'union') continue;
          this.cAccess(pa, file, c.fn, a.k === 'addr' ? a.e : { k: 'deref', e: a }, kind, c.loc);
        }
      }
    }
  }

  private taskCreator(name: string): { pos?: number } | undefined {
    for (const spec of this.opts.taskCreators ?? []) {
      const [n, pos] = spec.split(':');
      if (n === name) return { pos: pos === undefined ? undefined : Number(pos) };
    }
    return DEFAULT_TASK_CREATORS.includes(name) ? {} : undefined;
  }

  // ---------------- Python / JS / TS ----------------
  private classChain(id: string): ClassInfo[] {
    const out: ClassInfo[] = [], seen = new Set<string>(), queue = [id];
    while (queue.length) {
      const c = this.model.classes[queue.shift()!];
      if (!c || seen.has(c.id)) continue;
      seen.add(c.id);
      out.push(c);
      for (const b of c.bases) {
        const bc = this.symbols.classes(c.file, b);
        if (bc) queue.push(bc.id);
      }
    }
    return out;
  }
  private member(classId: string, name: string): Ref {
    for (const c of this.classChain(classId)) {
      const m = c.methodIds.find((x) => this.model.functions[x]?.name === name);
      if (m) return ref('fn', [m]);
      const v = this.fieldVars.get(`${c.id}\n${name}`);
      if (v) return ref('var', [v]);
    }
    return ref('none');
  }

  private resolve(file: string, fnId: string, e: PExpr): Ref {
    if (e.k === 'index') return this.resolve(file, fnId, e.e);
    if (e.k === 'var') {
      if (e.name === '<self>') return ref('self', [e.id!]);
      if (e.name === '<super>') return ref('super', [e.id!]);
      if (e.id && this.model.variables[e.id]) return ref('var', [e.id]);
      // 入れ子の関数
      const scope = fnId.slice(file.length + 1).split('.');
      for (let i = scope.length; i > 0; i--) {
        const id = `${file}#${scope.slice(0, i).join('.')}.${e.name}`;
        if (this.model.functions[id] && !this.model.functions[id].className) return ref('fn', [id]);
      }
      const modules = this.symbols.moduleAlias(file, e.name);
      if (modules?.length) return { ...ref('module'), files: modules };
      const v = this.symbols.variables(file, e.name);
      if (v.items.length && v.items[0].file === file) return ref('var', v.items.map((x) => x.id), v.certainty);
      const f = this.symbols.functions(file, e.name);
      if (f.items.length) return ref('fn', f.items.map((x) => x.id), f.certainty);
      const c = this.symbols.classes(file, e.name);
      if (c) return ref('class', [c.id]);
      if (v.items.length) return ref('var', v.items.map((x) => x.id), v.certainty);
      return ref(this.symbols.isExternalImport(file, e.name) ? 'external' : 'none');
    }
    if (e.k !== 'member') return ref('none');
    const b = this.resolve(file, fnId, e.e);
    switch (b.kind) {
      case 'self': return this.member(b.ids[0], e.name);
      case 'super': {
        for (const c of this.classChain(b.ids[0]).slice(1)) {
          const m = c.methodIds.find((x) => this.model.functions[x]?.name === e.name);
          if (m) return ref('fn', [m]);
        }
        return ref('external');
      }
      case 'class': return this.member(b.ids[0], e.name);
      case 'module': {
        const items = [...(b.files ?? [])];
        const fns = items.map((f) => `${f}#${this.symbols.exportedName(f, e.name)}`);
        const fn = fns.filter((x) => this.model.functions[x]);
        if (fn.length) return ref('fn', fn);
        const v = fns.filter((x) => this.model.variables[x]);
        if (v.length) return ref('var', v);
        const cls = fns.filter((x) => this.model.classes[x]);
        if (cls.length) return ref('class', cls);
        return ref('external');
      }
      case 'var': {
        const v = this.model.variables[b.ids[0]];
        const cls = v?.typeName ? this.symbols.classes(v.file, v.typeName) : undefined;
        if (cls) {
          const m = this.member(cls.id, e.name);
          if (m.kind !== 'none') return m;
        }
        return { ...b, field: b.field ? `${b.field}.${e.name}` : e.name };
      }
      case 'external': return b;
      default: return ref(e.e.k === 'member' || e.e.k === 'call' ? 'var' : 'external');
    }
  }

  private linkScript(f: FileFacts): void {
    for (const a of f.accesses) {
      const r = this.resolve(f.file, a.fn, a.expr);
      if (r.kind !== 'var') continue;
      for (const id of r.ids) {
        this.addAccess({ variableId: id, functionId: a.fn || undefined, kind: a.kind, via: 'direct', certainty: r.certainty, loc: a.loc, field: r.field });
      }
    }
    f.calls.forEach((c, i) => this.scriptCall(f, c, i));
  }

  private constructorOf(classId: string): string | undefined {
    for (const c of this.classChain(classId)) {
      const m = c.methodIds.find((x) => ['__init__', 'constructor'].includes(this.model.functions[x]?.name));
      if (m) return m;
    }
    return undefined;
  }

  private scriptCall(f: FileFacts, c: RawCall, index: number): void {
    const base = { callerId: c.fn, loc: c.loc, order: c.order, context: c.context, site: `${f.file}:${index}`, calleeText: c.name, args: c.argAt };
    const method = c.callee.k === 'member';
    const emit = (ids: string[], via: CallSite['via'], certainty: Certainty) => ids.forEach((calleeId) => this.model.calls.push({ ...base, calleeId, via, certainty }));
    const r = this.resolve(f.file, c.fn, c.callee);
    if (r.kind === 'fn') emit(r.ids, method ? 'method' : 'direct', r.ids.length > 1 ? 'possible' : r.certainty);
    else if (r.kind === 'class') {
      const ctor = this.constructorOf(r.ids[0]);
      if (ctor) emit([ctor], 'method', 'certain');
    } else {
      // 型が分からないレシーバは、同じ名前のメソッドを「可能性」として扱う
      const byName = method && r.kind === 'var' ? (this.methodsByName.get((c.callee as { name: string }).name) ?? []).filter((id) => this.sameFamily(id, f)) : [];
      if (byName.length) emit(byName, 'method', 'possible');
      else this.model.calls.push({ ...base, via: method ? 'method' : 'direct', certainty: 'unresolved' });
    }
    const spawns = /(^|\.)(Thread|Process|create_task|Worker|setInterval|setTimeout)$/.test(c.name);
    for (const arg of c.args) {
      if (arg.k !== 'var' && arg.k !== 'member') continue;
      const a = this.resolve(f.file, c.fn, arg);
      if (a.kind !== 'fn') continue;
      emit(a.ids, 'callback', 'possible');
      if (spawns) for (const id of a.ids) this.model.functions[id].entry ??= { kind: 'task', label: `非同期 ${this.model.functions[id].name}` };
    }
  }
  private sameFamily(fnId: string, f: FileFacts): boolean {
    const other = this.symbols.facts(this.model.functions[fnId].file)!.lang;
    return (other === 'python') === (f.lang === 'python') && other !== 'c';
  }

  // ---------------- 共通 ----------------
  private entries(): void {
    const patterns = [...DEFAULT_ISR, ...(this.opts.isrPatterns ?? [])].map(globToRegExp);
    for (const f of this.facts) {
      for (const e of f.entries) {
        const r = this.symbols.functions(f.file, e.name);
        for (const fn of r.items) this.model.functions[fn.id].entry ??= { kind: e.kind, label: e.label };
      }
      if (f.lang !== 'c') continue;
      for (const { id } of f.functions) {
        const fn = this.model.functions[id];
        if (fn.isMacro || fn.entry) continue;
        if (fn.name === 'main') fn.entry = { kind: 'main', label: 'main' };
        else if (patterns.some((p) => p.test(fn.name))) fn.entry = { kind: 'isr', label: `割り込み ${fn.name}` };
      }
    }
  }

  private dependencies(): void {
    const seen = new Set<string>();
    const add = (from: string, to: string, kind: Dependency['kind']) => {
      const k = `${from}\n${to}\n${kind}`;
      if (from === to || seen.has(k)) return;
      seen.add(k);
      this.model.deps.push({ from, to, kind });
    };
    for (const f of this.facts) for (const im of f.imports) for (const t of this.symbols.moduleFiles(f.file, im.module)) add(f.file, t, 'import');
    for (const c of this.model.calls) if (c.calleeId) add(c.loc.file, this.model.functions[c.calleeId].file, 'call');
    for (const a of this.model.accesses) {
      const v = this.model.variables[a.variableId];
      if (v && !v.isPseudo && (v.scope === 'global' || v.scope === 'register')) add(a.loc.file, v.file, 'variable');
    }
  }

  link(): ProjectModel {
    this.entries();
    const c = this.facts.filter((f) => f.lang === 'c');
    if (c.length) this.linkC(c);
    for (const f of this.facts) if (f.lang !== 'c') this.linkScript(f);
    this.dependencies();
    return this.model;
  }
}

export function link(facts: FileFacts[], opts: LinkOptions = {}): ProjectModel {
  return new Linker([...facts].sort((a, b) => (a.file < b.file ? -1 : 1)), opts).link();
}
