/**
 * 変数のタイミング用の逆追跡(docs/SPEC.md §5.1)。
 * 変数への書き込みから「値の元」と「実行条件」になった変数をさかのぼり、それを書き換える関数と呼び出し経路を集め、
 * 起点(main・割り込み・タスク・呼び出し元のない関数)ごとの実行順に並べる。
 */
import type { Access, ArgSpan, Assign, CallSite, Flow, Loc, ProjectModel, Span, VariableInfo } from '../model';
import { negate } from '../extract/common';
import { fieldOf, rootOf } from '../pointer';
import { accessIndex, callIndex, isRegistration, uniqueName, writes, type AccessIndex, type CallIndex } from './common';
import { walkCalls } from './walk';

export type Reason = '値' | '条件';
export interface Cause { lane: string; reason: Reason }
export interface TimingWrite { lane: string; value: string; cond?: string; possible: boolean; causes: Cause[] }
export interface TimingStep { stack: string[]; writes: TimingWrite[] }
export interface Segment { label: string; kind: 'main' | 'isr' | 'task' | 'other'; from: number; to: number }
export interface TimingTrace {
  steps: TimingStep[]; segments: Segment[]; lanes: string[];
  /** 実際にさかのぼった段数 */
  depth: number;
  /** 段数の上限で、その先を追わなかった変数 */
  beyond: string[];
  /** 図に入りきらない変化がある */
  truncated: boolean;
  /** 量の上限で、値や条件の元を途中までしか追っていない */
  limited: boolean;
}

/** 実行条件。until: goto の飛び先(ここから先は関係がない) */
interface Guard { ats: Span[]; text: string; until?: string }
interface Item { flow: Flow; at: Span; guards: Guard[] }
/** そこから先へ進まない場所と、そこへ至る条件 */
interface Escape { type: 'return' | 'throw' | 'break' | 'continue' | 'goto'; conds: Guard[]; label?: string }
interface Place { id: string; field?: string }
/** 元の変数 */
interface Source extends Place { reason: Reason }
/** どの呼び出しから入ったか(引数を、その呼び出しの実引数だけに結び付ける) */
interface Ctx { site: CallSite; parent?: Ctx }
/** 1回の問い合わせ。left は残りの仕事量、via は値や条件を作る途中で通る関数 */
interface Query { seen: Set<string>; left: number; via: Set<string> }
interface Found { sources: Source[]; via: Set<string> }

const INFINITE = /^\(?(無限ループ|1|true|True|TRUE)\)?$/;
const VISIBLE = new Set(['global', 'fileStatic', 'register', 'field']);
const MAX_WORK = 400, MAX_CALLERS = 2000;
const inside = (s: Span, l: Loc): boolean =>
  (l.line > s[0] || (l.line === s[0] && l.col >= s[1])) && (l.endLine < s[2] || (l.endLine === s[2] && l.endCol <= s[3]));
const spanOf = (l: Loc): Span => [l.line, l.col, l.endLine, l.endCol];
const locOf = (s: Span): Loc => ({ file: '', line: s[0], col: s[1], endLine: s[2], endCol: s[3] });
const sameLoc = (a: Loc, b: Loc) => a.line === b.line && a.col === b.col && a.endLine === b.endLine && a.endCol === b.endCol;
const smaller = (a: Span, b: Span) => a[2] - a[0] < b[2] - b[0] || (a[2] - a[0] === b[2] - b[0] && a[3] - a[1] < b[3] - b[1]);
const keyOf = (p: Place) => (p.field ? `${p.id}::${p.field}` : p.id);
const placeOf = (key: string): Place => ({ id: rootOf(key), field: fieldOf(key) });
/** フィールドが重なるか(未指定は全体) */
const overlaps = (a?: string, b?: string) => !a || !b || a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
const isRead = (a: Access) => a.kind === 'read' || a.kind === 'readwrite';

class Tracer {
  limited = false;
  readonly variable: VariableInfo;
  private acc: AccessIndex;
  private calls: CallIndex;
  private itemCache = new Map<string, Item[]>();
  private writeCache = new Map<Access, Found>();
  private callerCache = new Map<string, CallSite[]>();
  private condCache = new Map<string, Found>();
  constructor(private m: ProjectModel, readonly target: string) {
    this.acc = accessIndex(m);
    this.calls = callIndex(m);
    this.variable = m.variables[target];
  }
  query(): Query { return { seen: new Set(), left: MAX_WORK, via: new Set() }; }

  // ---- 関数内の文と、その実行条件 ----
  private items(fn: string): Item[] {
    const cached = this.itemCache.get(fn);
    if (cached) return cached;
    const list: Item[] = [];
    this.itemCache.set(fn, list);
    const under = (g: Guard[], es: Escape[]): Escape[] => es.map((e) => ({ ...e, conds: [...g, ...e.conds] }));
    const both = (e: Escape) => e.conds.map((c) => c.text).join(' && ');
    /** 並びを調べ、途中で抜ける場所を返す。抜ける条件は、後ろの文の実行条件になる */
    const visit = (flows: Flow[], outer: Guard[]): Escape[] => {
      let guards = outer;
      const out: Escape[] = [];
      for (const s of flows) {
        if (s.label) guards = guards.filter((g) => g.until !== s.label);
        const after: Guard[] = [];
        let escapes: Escape[] = [];
        const guard = (text: string): Guard[] => ('at' in s && s.at ? [{ ats: [s.at], text }] : []);
        if (s.k !== 'try' && s.at) list.push({ flow: s, at: s.at, guards });
        switch (s.k) {
          case 'jump':
            escapes = [{ type: s.type, conds: [], label: s.type === 'goto' ? s.text.replace(/^goto\s+/, '') : undefined }];
            break;
          case 'if': {
            const yes = guard(s.cond), no = guard(negate(s.cond));
            escapes = [...under(yes, visit(s.then, [...guards, ...yes])), ...under(no, visit(s.else, [...guards, ...no]))];
            break;
          }
          case 'loop': {
            const infinite = INFINITE.test(s.cond), own = infinite || s.doWhile ? [] : guard(s.cond), from = list.length;
            const body = visit(s.body, [...guards, ...own]);
            escapes = under(own, body.filter((e) => e.type !== 'break' && e.type !== 'continue'));
            // 無限ループの後ろは break したときだけ、待ちループの後ろは条件が崩れたときだけ動く
            if (infinite) for (const e of body) { if (e.type === 'break' && e.conds.length) after.push({ ats: e.conds.flatMap((c) => c.ats), text: both(e) }); }
            else if (s.at && this.waits(fn, s, list.slice(from))) after.push(...guard(negate(s.cond)));
            break;
          }
          case 'switch': {
            let labels: string[] = [];
            for (const c of s.cases) {
              labels.push(c.label);
              const g = guard(labels.length === 1 && c.label === 'default' ? `${s.subject} が default` : `${s.subject} == ${labels.join(' / ')}`);
              escapes.push(...under(g, visit(c.body, [...guards, ...g])).filter((e) => e.type !== 'break'));
              if (s.exclusive || c.body.at(-1)?.k === 'jump') labels = [];
            }
            break;
          }
          case 'try': {
            escapes = visit(s.body, guards).filter((e) => e.type !== 'throw' || !s.handlers.length);
            for (const h of s.handlers) escapes.push(...visit(h.body, guards));
            // finally は、途中で抜けても必ず動く
            escapes.push(...visit(s.final, guards));
            break;
          }
        }
        for (const e of escapes) if (e.conds.length) after.push({ ats: e.conds.flatMap((c) => c.ats), text: negate(both(e)), until: e.label });
        guards = [...guards, ...after];
        out.push(...escapes);
      }
      return out;
    };
    visit(this.m.flows[fn] ?? [], []);
    return list;
  }
  /** 自分では変えない変数の変化を待つループか(割り込みのフラグ待ちなど) */
  private waits(fn: string, s: Extract<Flow, { k: 'loop' }>, body: Item[]): boolean {
    if (/^for /.test(s.cond) || s.body.some((b) => b.k === 'stmt' && b.update)) return false;
    const all = this.acc.byFn.get(fn) ?? [];
    const written = new Set(all.filter((a) => writes(a) && (inside(s.at!, a.loc) || body.some((i) => inside(i.at, a.loc)))).map((a) => a.variableId));
    const reads = all.filter((a) => isRead(a) && inside(s.at!, a.loc));
    if (reads.some((a) => VISIBLE.has(this.m.variables[a.variableId]?.scope) && !written.has(a.variableId))) return true;
    return !reads.some((a) => written.has(a.variableId)) && s.calls.length > 0;
  }
  private itemAt(fn: string, loc: Loc): Item | undefined {
    let best: Item | undefined;
    for (const i of this.items(fn)) if (inside(i.at, loc) && (!best || smaller(i.at, best.at))) best = i;
    return best;
  }
  /** loc を実行する条件(囲む文、手前で抜ける文、式の中の分岐) */
  private guardsAt(fn: string, loc: Loc): Guard[] {
    const item = this.itemAt(fn, loc);
    if (!item) return [];
    const inner = (item.flow.inner ?? []).filter((i) => inside(i.body, loc)).sort((a, b) => (smaller(b.body, a.body) ? -1 : 1));
    return [...item.guards, ...inner.map((i) => ({ ats: [i.at], text: i.text }))];
  }
  /** 値を返す文 */
  private returns(fn: string): Item[] {
    return this.items(fn).filter(({ flow }) => (flow.k === 'jump' && flow.type === 'return' && !/^return;?$/.test(flow.text)) || (flow.k === 'stmt' && !!flow.returns));
  }

  // ---- 値の元をさかのぼる ----
  /** spans の範囲で読む変数。ローカル変数・引数・戻り値は、その元まで展開する */
  private sources(fn: string, spans: Span[], reason: Reason, q: Query, ctx?: Ctx, exclude?: Loc): Source[] {
    if (!spans.length) return [];
    if (q.left-- <= 0) { this.limited = true; return []; }
    const out: Source[] = [];
    const within = (l: Loc) => spans.some((s) => inside(s, l));
    // 三項演算子の条件は、値ではなく条件として扱う
    const why = (l: Loc): Reason => (this.itemAt(fn, l)?.flow.inner?.some((i) => i.pick && inside(i.at, l)) ? '条件' : reason);
    // 中身の分かる関数の実引数は、その関数の中で使われたときだけ元とみなす
    const bySite = new Map<string, CallSite[]>();
    for (const c of this.calls.out.get(fn) ?? []) {
      if (c.via === 'callback' || !within(c.loc)) continue;
      const list = bySite.get(c.site);
      if (list) list.push(c); else bySite.set(c.site, [c]);
    }
    const known = [...bySite.values()].filter((sites) => sites.every((c) => c.calleeId && this.returns(c.calleeId).length));
    const skip = known.flatMap((sites) => (sites[0].args ?? []).map((a) => a.at));
    const skipped = (l: Loc) => skip.some((s) => inside(s, l));
    for (const site of known.flat()) {
      if (skipped(site.loc)) continue;
      const callee = site.calleeId!, key = `ret:${site.site}:${callee}:${ctx?.site.site ?? ''}`;
      if (q.seen.has(key)) continue;
      q.seen.add(key);
      q.via.add(callee);
      const inner: Ctx = { site, parent: ctx }, r = why(site.loc);
      for (const i of this.returns(callee)) {
        out.push(...this.sources(callee, [i.at], r, q, inner));
        out.push(...this.sources(callee, i.guards.flatMap((g) => g.ats), '条件', q, inner));
      }
    }
    const reads = (this.acc.byFn.get(fn) ?? []).filter((a) => isRead(a) && within(a.loc) && !skipped(a.loc));
    for (const a of reads) {
      const v = this.m.variables[a.variableId];
      if (!v || (exclude && inside(spanOf(exclude), a.loc))) continue;
      // *p の p 自体は「どこを指すか」であって値の元ではない(ポインタ参照図で見る)
      if (v.isPointer && reads.some((b) => b !== a && b.via === 'pointer' && !sameLoc(a.loc, b.loc) && inside(spanOf(b.loc), a.loc))) continue;
      out.push(...this.expand({ id: a.variableId, field: a.field }, fn, why(a.loc), q, ctx));
    }
    return out;
  }
  private expand(p: Place, fn: string, reason: Reason, q: Query, ctx?: Ctx): Source[] {
    const v = this.m.variables[p.id];
    if (p.id === this.target || VISIBLE.has(v.scope)) return v.isConst && p.id !== this.target && !this.writesTo(p).length ? [] : [{ ...p, reason }];
    const key = `var:${keyOf(p)}:${ctx?.site.site ?? ''}:${reason}`;
    if (q.seen.has(key)) return [];
    q.seen.add(key);
    const out: Source[] = [];
    for (const w of this.writesTo(p)) {
      const at = w.functionId!;
      let from: (Ctx | undefined)[] = [at === fn ? ctx : undefined];
      if (at !== fn) {
        // get(&x) のような出力引数は、x を渡した呼び出しだけに絞る
        q.via.add(at);
        const sites = (this.calls.out.get(fn) ?? []).filter((c) => c.calleeId === at && this.passes(c, p.id));
        if (sites.length) from = sites.map((site) => ({ site, parent: ctx }));
      }
      for (const c of from) {
        if (!this.reaches(w, c)) continue;
        out.push(...this.valueOf(w, reason, q, c), ...this.sources(at, this.guardsAt(at, w.loc).flatMap((g) => g.ats), '条件', q, c));
      }
    }
    if (v.scope === 'param' && v.ownerFunctionId) out.push(...this.argument(v, reason, q, ctx));
    return out;
  }
  private argOf(site: CallSite, v: VariableInfo): ArgSpan | undefined {
    const byName = site.args?.find((a) => a.name === v.name);
    const arg = byName ?? site.args?.[v.paramIndex ?? -1];
    return arg && (!arg.name || arg.name === v.name) ? arg : undefined;
  }
  /** 引数 v に渡される値の元 */
  argument(v: VariableInfo, reason: Reason, q: Query, ctx?: Ctx): Source[] {
    const callee = v.ownerFunctionId!, out: Source[] = [];
    const sites = ctx?.site.calleeId === callee ? [{ site: ctx.site, outer: ctx.parent }] : this.callers(callee).map((site) => ({ site, outer: undefined }));
    for (const { site, outer } of sites) {
      if (q.left <= 0) { this.limited = true; break; }
      const arg = this.argOf(site, v);
      if (arg) out.push(...this.sources(site.callerId, [arg.at], reason, q, outer));
    }
    return out;
  }
  /** 呼び出しの実引数で、変数 id のアドレスを渡しているか */
  private passes(site: CallSite, id: string): boolean {
    return (this.acc.byFn.get(site.callerId) ?? []).some((a) => a.kind === 'address' && a.variableId === id && !!site.args?.some((s) => inside(s.at, a.loc)));
  }
  /** この呼び出しから入ったとき、引数のポインタ経由の書き込みが、その変数に届き得るか */
  reaches(w: Access, ctx?: Ctx): boolean {
    if (w.via !== 'pointer' || !ctx || ctx.site.calleeId !== w.functionId) return true;
    const pointer = w.pointerPath?.at(-1);
    const v = pointer && !fieldOf(pointer) ? this.m.variables[rootOf(pointer)] : undefined;
    if (!v || v.scope !== 'param' || v.ownerFunctionId !== w.functionId || this.writesTo({ id: v.id }).length) return true;
    const arg = this.argOf(ctx.site, v);
    const given = arg ? (this.acc.byFn.get(ctx.site.callerId) ?? []).filter((a) => inside(arg.at, a.loc)) : [];
    // &x のように、渡す先がその場で分かるときだけ絞り込む
    if (!given.length || given.some((a) => a.kind !== 'address')) return true;
    return given.some((a) => a.variableId === w.variableId);
  }
  private assignOf(fn: string, loc: Loc): Assign | undefined {
    const flow = this.itemAt(fn, loc)?.flow;
    if (flow?.k !== 'stmt') return undefined;
    return flow.assigns.filter((a) => a.at && inside(a.at, loc)).sort((a, b) => (smaller(a.at!, b.at!) ? -1 : 1))[0];
  }
  /** 書き込みの右辺の元 */
  private valueOf(w: Access, reason: Reason, q: Query, ctx?: Ctx): Source[] {
    const fn = w.functionId!, from = this.assignOf(fn, w.loc)?.from;
    if (from) return this.sources(fn, [from], reason, q, ctx);
    // memcpy などは呼び出し全体が書き込みの場所になる
    const isCall = (this.calls.out.get(fn) ?? []).some((c) => sameLoc(c.loc, w.loc));
    return this.sources(fn, [isCall ? spanOf(w.loc) : this.itemAt(fn, w.loc)?.at ?? spanOf(w.loc)], reason, q, ctx, isCall ? undefined : w.loc);
  }

  // ---- 書き込みと呼び出し元 ----
  writesTo(p: Place): Access[] {
    return (this.acc.byVar.get(p.id) ?? []).filter((a) => writes(a) && a.functionId && overlaps(p.field, a.field));
  }
  callers(fn: string): CallSite[] {
    let out = this.callerCache.get(fn);
    if (!out) this.callerCache.set(fn, (out = (this.calls.in.get(fn) ?? []).filter((c) => !isRegistration(this.m, c))));
    return out;
  }
  closure(fns: Iterable<string>): Set<string> {
    const seen = new Set(fns), queue = [...seen];
    for (let i = 0; i < queue.length; i++) for (const c of this.callers(queue[i])) if (!seen.has(c.callerId)) { seen.add(c.callerId); queue.push(c.callerId); }
    return seen;
  }
  /** 書き込みの値と条件の元 */
  causesOf(w: Access, q: Query, ctx?: Ctx): Source[] {
    const fn = w.functionId!;
    return [...this.valueOf(w, '値', q, ctx), ...this.sources(fn, this.guardsAt(fn, w.loc).flatMap((g) => g.ats), '条件', q, ctx)];
  }
  /** その呼び出しが起きる条件の元 */
  callConds(site: CallSite, q: Query, outer?: Ctx): Source[] {
    const fn = site.callerId;
    const out = this.sources(fn, this.guardsAt(fn, site.loc).flatMap((g) => g.ats), '条件', q, outer);
    if (site.via === 'functionPointer' && site.certainty !== 'certain') {
      // どの関数を指すかを決めた変数
      for (const a of this.acc.byFn.get(fn) ?? []) {
        if (isRead(a) && this.m.variables[a.variableId] && inside(spanOf(site.loc), a.loc) && !site.args?.some((s) => inside(s.at, a.loc))) out.push(...this.expand({ id: a.variableId, field: a.field }, fn, '条件', q, outer));
      }
    }
    return out;
  }
  /** 呼び出し元を区別しない、候補すべて */
  allCauses(w: Access): Found {
    let f = this.writeCache.get(w);
    if (!f) { const q = this.query(); this.writeCache.set(w, (f = { sources: this.causesOf(w, q), via: q.via })); }
    return f;
  }
  allConds(fn: string): Found {
    let f = this.condCache.get(fn);
    if (!f) {
      const q = this.query(), sources: Source[] = [];
      for (const c of this.callers(fn)) { if (q.left <= 0) { this.limited = true; break; } sources.push(...this.callConds(c, q)); }
      if (fn === this.variable.ownerFunctionId && this.variable.scope === 'param') sources.push(...this.argument(this.variable, '値', q));
      this.condCache.set(fn, (f = { sources, via: q.via }));
    }
    return f;
  }
  valueText(w: Access): string {
    const flow = this.itemAt(w.functionId!, w.loc)?.flow;
    return this.assignOf(w.functionId!, w.loc)?.value ?? (flow && 'text' in flow ? flow.text.replace(/;$/, '') : '更新');
  }
  condText(w: Access): string | undefined { return this.guardsAt(w.functionId!, w.loc).at(-1)?.text; }
  flowOf(w: Access): Flow | undefined { return this.itemAt(w.functionId!, w.loc)?.flow; }
}

type Part = { root: string; phase: 'init' | 'main' | 'loop'; steps: TimingStep[]; sources: Set<string>; writes: Set<string> };

/** 段数 depth で組み立てる。allow: 前回、実際に原因としてつながった変数だけに絞る */
function build(m: ProjectModel, t: Tracer, depth: number, max: { steps: number; lanes: number }, allow?: Place[]): TimingTrace | undefined {
  const target = t.target, limit = max.steps * 2;
  const param = t.variable.scope === 'param' ? t.variable.ownerFunctionId : undefined;
  let truncated = false;
  // ---- 変数をさかのぼる ----
  const nodes = new Map<string, Place & { depth: number }>([[target, { id: target, depth: 0 }]]);
  const events = new Set<Access>(), beyond = new Set<string>(), via = new Set<string>(), asked = new Set<string>();
  const queue = [...nodes.values()];
  const follow = (found: Found, at: number): void => {
    for (const f of found.via) via.add(f);
    for (const s of found.sources) {
      const key = keyOf(s);
      if (nodes.has(key) || nodes.has(s.id) || (allow && !allow.some((a) => a.id === s.id && overlaps(a.field, s.field)))) continue;
      if (at >= depth) { beyond.add(key); continue; }
      const next = { id: s.id, field: s.field, depth: at + 1 };
      nodes.set(key, next);
      queue.push(next);
    }
  };
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    const up = (fns: string[]): void => {
      for (let k = 0; k < fns.length; k++) {
        if (asked.has(fns[k])) continue;
        if (asked.size >= MAX_CALLERS) { t.limited = true; return; }
        asked.add(fns[k]);
        follow(t.allConds(fns[k]), n.depth);
        for (const c of t.callers(fns[k])) fns.push(c.callerId);
      }
    };
    if (n.id === target && param) up([param]);
    for (const w of t.writesTo(n)) {
      if (events.size >= limit) { if (depth > 0) return undefined; truncated = true; break; }
      events.add(w);
      follow(t.allCauses(w), n.depth);
      up([w.functionId!]);
    }
    if (depth > 0 && nodes.size > max.lanes * 4) return undefined;
  }
  // 変数全体と、そのフィールドの両方があるときは全体にまとめる
  const all = [...nodes.values()];
  const places = all.filter((p) => !p.field || !all.some((q) => q !== p && q.id === p.id && (!q.field || p.field!.startsWith(`${q.field}.`))));
  const lanes = (p: Place) => places.filter((q) => q.id === p.id && overlaps(p.field, q.field));

  // ---- 関係する関数 ----
  const writers = new Set([...events].map((w) => w.functionId!));
  if (param) writers.add(param);
  const relevant = t.closure(writers);
  for (const f of via) relevant.add(f);
  const byFlow = new Map<Flow, Access[]>(), loose = new Map<string, Access[]>();
  for (const w of events) {
    const flow = t.flowOf(w);
    if (flow) byFlow.set(flow, [...(byFlow.get(flow) ?? []), w]);
    else loose.set(w.functionId!, [...(loose.get(w.functionId!) ?? []), w]);
  }

  // ---- 起点ごとに実行順でたどる ----
  const seen = new Set<Access>(), parts: Part[] = [];
  let total = 0;
  const put = (steps: TimingStep[], stack: string[], fresh: boolean, writesNow: (step: TimingStep) => void): void => {
    if (!fresh) steps.push({ stack: [...stack], writes: [] });
    writesNow(steps.at(-1)!);
  };
  const record = (step: TimingStep, p: Place, value: string, cond: string | undefined, possible: boolean, found: Source[]): void => {
    for (const lane of lanes(p)) {
      const key = keyOf(lane), causes = new Map<string, Reason>();
      for (const s of found) for (const l of lanes(s)) {
        const k = keyOf(l);
        if (k !== key && causes.get(k) !== '値') causes.set(k, s.reason);
      }
      const part = p.field && p.field !== lane.field ? `.${lane.field ? p.field.slice(lane.field.length + 1) : p.field}=` : '';
      step.writes.push({ lane: key, value: part + value, cond, possible, causes: [...causes].map(([k, reason]) => ({ lane: k, reason })) });
    }
  };
  const add = (root: string, phase: Part['phase'], list: TimingStep[]): boolean => {
    // 最後の変化より後ろは関係がない
    let end = list.length;
    while (end && !list[end - 1].writes.length) end--;
    if (!end) return false;
    const steps = list.slice(0, end);
    total += end;
    parts.push({
      root, phase, steps, sources: new Set(steps.flatMap((s) => s.writes.flatMap((w) => w.causes.map((c) => c.lane)))),
      writes: new Set(steps.flatMap((s) => s.writes.map((w) => w.lane))),
    });
    return true;
  };
  const run = (root: string): void => {
    const steps: TimingStep[] = [{ stack: [root], writes: [] }];
    const stack = [root];
    /** 呼び出しの経路。conds: その呼び出しが起きる条件 / sure: 経路が確実か(関数ポインタの候補などを通ると可能性になる) */
    const frames: { ctx?: Ctx; conds: Source[]; sure: boolean }[] = [{ conds: [], sure: true }];
    let boundary = -1, fresh = true;
    const write = (w: Access): void => {
      seen.add(w);
      const top = frames.at(-1)!;
      if (!t.reaches(w, top.ctx)) return;
      const p = { id: w.variableId, field: w.field };
      // 1段の中では、同じ変数は1回だけ変わる
      const again = steps.at(-1)!.writes.some((x) => lanes(p).some((l) => keyOf(l) === x.lane));
      put(steps, stack, fresh && !again, (s) => record(s, p, t.valueText(w), t.condText(w), w.certainty !== 'certain' || !top.sure, [...t.causesOf(w, t.query(), top.ctx), ...top.conds]));
    };
    /** 同じ文の書き込みは1段にまとめる */
    const writeAll = (list: Access[]): void => { for (const w of list) { const n = steps.length, k = steps.at(-1)!.writes.length; write(w); if (steps.length > n || steps.at(-1)!.writes.length > k) fresh = true; } fresh = false; };
    const enter = (fn: string): void => { const list = loose.get(fn); if (list) { writeAll(list); } };
    enter(root);
    const r = walkCalls(m, root, { maxDepth: Infinity, once: true }, {
      call: (_f, [site], recursive) => {
        if (recursive) return;
        const outer = frames.at(-1)!, callee = site.calleeId!;
        frames.push({ ctx: { site, parent: outer.ctx }, conds: [...outer.conds, ...t.callConds(site, t.query(), outer.ctx)].slice(0, 200), sure: outer.sure && site.certainty === 'certain' });
        stack.push(callee);
        steps.push({ stack: [...stack], writes: [] });
        fresh = true;
        if (callee === param) {
          const top = frames.at(-1)!;
          record(steps.at(-1)!, { id: target }, '引数', undefined, !top.sure, [...t.argument(t.variable, '値', t.query(), top.ctx), ...top.conds]);
          fresh = false;
        }
        enter(callee);
      },
      ret: () => { stack.pop(); frames.pop(); fresh = false; },
      open: (kind, label) => { if (kind === 'loop' && stack.length === 1 && boundary < 0 && INFINITE.test(label)) { boundary = steps.length; fresh = false; } },
      stmt: (_f, s) => { const list = byFlow.get(s); if (list) writeAll(list); },
    }, limit, (_f, s) => byFlow.has(s), (c) => !!c.calleeId && relevant.has(c.calleeId) && !isRegistration(m, c));
    truncated ||= r.truncated;
    if (boundary < 0) add(root, 'main', steps);
    else {
      const init = add(root, 'init', steps.slice(0, boundary));
      add(root, init ? 'loop' : 'main', steps.slice(boundary));
    }
  };
  const order = (f: string) => ({ main: 0, isr: 1, task: 2 })[m.functions[f].entry?.kind as 'main'] ?? 3;
  const roots = [...relevant].filter((f) => m.functions[f].entry || !t.callers(f).some((c) => relevant.has(c.callerId)))
    .sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1));
  for (const r of roots) { if (total > limit) { truncated = true; break; } run(r); }
  // 互いに呼び合うだけで起点が無い関数
  for (const w of events) if (!seen.has(w) && !truncated) run(w.functionId!);
  if (truncated && depth > 0) return undefined;
  // たどっても出てこない書き込みは、黙って省かず、経路なしで出す
  const missed = truncated && parts.some((p) => p.writes.has(target)) ? [] : [...events].filter((w) => !seen.has(w));
  for (const w of missed) {
    const step: TimingStep = { stack: [w.functionId!], writes: [] };
    record(step, { id: w.variableId, field: w.field }, t.valueText(w), t.condText(w), w.certainty !== 'certain', t.allCauses(w).sources);
    add(w.functionId!, 'main', [step]);
  }

  // ---- 区間の順序: 初期化 → 原因を書く区間 → それを使う区間 ----
  const sorted = parts.filter((p) => p.phase === 'init'), rest = parts.filter((p) => p.phase !== 'init');
  while (rest.length) {
    const waits = (p: Part) => [...p.sources].filter((s) => rest.some((q) => q !== p && q.writes.has(s))).length;
    let best = 0, score = Infinity;
    rest.forEach((p, i) => { const s = waits(p) * 2 + +p.writes.has(target); if (s < score) { best = i; score = s; } });
    sorted.push(...rest.splice(best, 1));
  }
  const steps: TimingStep[] = [], segments: Segment[] = [];
  for (const p of sorted) {
    const f = m.functions[p.root], kind = f.entry?.kind ?? 'other';
    const name = `${kind === 'isr' ? '割り込み ' : kind === 'task' ? 'タスク ' : ''}${uniqueName(m, f)}`;
    segments.push({ label: name + (p.phase === 'init' ? ' 初期化' : p.phase === 'loop' ? ' ループ' : ''), kind, from: steps.length, to: steps.length + p.steps.length });
    steps.push(...p.steps);
  }
  return { steps, segments, lanes: places.map(keyOf), depth, truncated, limited: false, beyond: [...beyond].filter((k) => !lanes(placeOf(k)).length) };
}

/** 対象まで、原因の線が実際につながっている変数 */
function connected(r: TimingTrace, target: string): Set<string> {
  const from = new Map<string, Set<string>>();
  for (const s of r.steps) for (const w of s.writes) {
    const set = from.get(w.lane) ?? new Set<string>();
    w.causes.forEach((c) => set.add(c.lane));
    from.set(w.lane, set);
  }
  const seen = new Set([target]), queue = [target];
  for (let i = 0; i < queue.length; i++) for (const c of from.get(queue[i]) ?? []) if (!seen.has(c)) { seen.add(c); queue.push(c); }
  return seen;
}

export function traceTiming(m: ProjectModel, target: string, opts: { maxDepth: number; maxSteps: number; maxLanes: number }): TimingTrace {
  const t = new Tracer(m, target), max = { steps: opts.maxSteps, lanes: opts.maxLanes };
  // 図に収まらないときは、さかのぼる段数を減らす(対象の変化を残すため)
  for (let depth = opts.maxDepth; ; depth--) {
    let r = build(m, t, depth, max);
    if (r && depth > 0) {
      // 呼び出しごとに見ると関係のなかった変数を除く
      const used = connected(r, target);
      if (used.size < r.lanes.length) r = build(m, t, depth, max, [...used].map(placeOf));
    }
    const fits = r && !r.truncated && r.steps.length <= max.steps && r.lanes.length <= max.lanes && new Set(r.steps.flatMap((s) => s.stack)).size <= max.lanes;
    if (r && (depth <= 0 || fits)) return { ...r, limited: t.limited };
  }
}
