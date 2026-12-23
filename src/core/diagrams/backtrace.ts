/**
 * 変数のタイミング用の逆追跡。
 * 変数への書き込みから「値の元」と「実行条件」になった変数をさかのぼり、それを書き換える関数と呼び出し経路を集め、
 * 起点(main・割り込み・タスク・呼び出し元のない関数)ごとの実行順に並べる。
 */
import type { Access, CallSite, Flow, Loc, ProjectModel, Span } from '../model';
import { fieldOf, rootOf } from '../pointer';
import { accessIndex, callIndex, isRegistration, uniqueName, writes, type AccessIndex, type CallIndex } from './common';
import { exits, walkCalls } from './walk';

export type Reason = '値' | '条件';
export interface Cause { lane: string; reason: Reason }
export interface TimingWrite { lane: string; value: string; cond?: string; possible: boolean; causes: Cause[] }
export interface TimingStep { stack: string[]; writes: TimingWrite[] }
export interface Segment { label: string; kind: 'main' | 'isr' | 'task' | 'other'; from: number; to: number }
export interface TimingTrace {
  steps: TimingStep[]; segments: Segment[]; lanes: string[]; fns: string[];
  /** 実際にさかのぼった段数 */
  depth: number;
  /** 段数の上限で、その先を追わなかった変数 */
  beyond: string[];
  truncated: boolean;
}

interface Guard { at: Span; text: string }
interface Item { flow: Flow; at: Span; guards: Guard[] }
/** 元の変数。fn は、それを評価している関数 */
interface Source { id: string; field?: string; reason: Reason; fn: string }
/** どの呼び出しから入ったか(引数を、その呼び出しの実引数だけに結び付ける) */
interface Ctx { site: CallSite; parent?: Ctx; depth: number }
interface Event { access: Access; fn: string; flow?: Flow; value: string; conds: string[]; own: Source[] }
interface Place { id: string; field?: string }

const INFINITE = /^\(?(無限ループ|1|true|True|TRUE)\)?$/;
const inside = (s: Span, l: Loc): boolean =>
  (l.line > s[0] || (l.line === s[0] && l.col >= s[1])) && (l.endLine < s[2] || (l.endLine === s[2] && l.endCol <= s[3]));
const spanOf = (l: Loc): Span => [l.line, l.col, l.endLine, l.endCol];
const sameLoc = (a: Loc, b: Loc) => a.line === b.line && a.col === b.col && a.endLine === b.endLine && a.endCol === b.endCol;
const smaller = (a: Span, b: Span) => a[2] - a[0] < b[2] - b[0] || (a[2] - a[0] === b[2] - b[0] && a[3] - a[1] < b[3] - b[1]);
const keyOf = (p: Place) => (p.field ? `${p.id}::${p.field}` : p.id);
/** フィールドが重なるか(未指定は全体) */
const overlaps = (a?: string, b?: string) => !a || !b || a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`);
const VISIBLE = new Set(['global', 'fileStatic', 'register', 'field']);
const MAX_CTX = 8;

class Tracer {
  private acc: AccessIndex;
  private calls: CallIndex;
  private itemCache = new Map<string, Item[]>();
  private eventCache = new Map<Access, Event>();
  private callerCache = new Map<string, CallSite[]>();
  private guardCache = new Map<string, Source[]>();
  constructor(private m: ProjectModel, private target: string) {
    this.acc = accessIndex(m);
    this.calls = callIndex(m);
  }

  // ---- 関数内の文と、その実行条件 ----
  private items(fn: string): Item[] {
    let out = this.itemCache.get(fn);
    if (out) return out;
    this.itemCache.set(fn, (out = []));
    const list = out;
    const visit = (flows: Flow[], outer: Guard[]): void => {
      let guards = outer;
      for (const s of flows) {
        if (s.k === 'try') { visit(s.body, guards); s.handlers.forEach((h) => visit(h.body, guards)); visit(s.final, guards); continue; }
        if (s.at) list.push({ flow: s, at: s.at, guards });
        const guard = (text: string): Guard[] => (s.at ? [...guards, { at: s.at, text }] : guards);
        if (s.k === 'if') {
          const yes = guard(s.cond), no = guard(`not (${s.cond})`);
          visit(s.then, yes);
          visit(s.else, no);
          // 片方が必ず抜けるなら、後ろの文はもう片方の条件のときだけ動く
          const a = exits(s.then), b = exits(s.else);
          if (a !== b) guards = a ? no : yes;
        } else if (s.k === 'loop') visit(s.body, s.doWhile || INFINITE.test(s.cond) ? guards : guard(s.cond));
        else if (s.k === 'switch') for (const c of s.cases) visit(c.body, guard(`${s.subject} == ${c.label}`));
      }
    };
    visit(this.m.flows[fn] ?? [], []);
    return out;
  }
  private itemAt(fn: string, loc: Loc): Item | undefined {
    let best: Item | undefined;
    for (const i of this.items(fn)) if (inside(i.at, loc) && (!best || smaller(i.at, best.at))) best = i;
    return best;
  }

  // ---- 値の元をさかのぼる ----
  /** spans の範囲で読む変数。ローカル変数・引数・戻り値は、その元まで展開する */
  private sources(fn: string, spans: Span[], reason: Reason, seen: Set<string>, ctx?: Ctx, exclude?: Loc): Source[] {
    const out: Source[] = [];
    const within = (l: Loc) => spans.some((s) => inside(s, l));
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
    for (const sites of known) {
      if (skipped(sites[0].loc)) continue;
      for (const site of sites) {
        const key = `ret:${site.site}:${site.calleeId}:${ctx?.site.site ?? ''}`;
        if (seen.has(key) || (ctx?.depth ?? 0) >= MAX_CTX) continue;
        seen.add(key);
        const inner: Ctx = { site, parent: ctx, depth: (ctx?.depth ?? 0) + 1 };
        for (const r of this.returns(site.calleeId!)) {
          out.push(...this.sources(site.calleeId!, [r.at], reason, seen, inner));
          out.push(...this.sources(site.calleeId!, r.guards.map((g) => g.at), '条件', seen, inner));
        }
      }
    }
    const reads = (this.acc.byFn.get(fn) ?? []).filter((a) => a.kind !== 'address' && a.kind !== 'write' && within(a.loc) && !skipped(a.loc));
    for (const a of reads) {
      const v = this.m.variables[a.variableId];
      if (!v || (exclude && inside(spanOf(exclude), a.loc))) continue;
      // *p の p 自体は「どこを指すか」であって値の元ではない(ポインタ参照図で見る)
      if (v.isPointer && reads.some((b) => b !== a && b.via === 'pointer' && !sameLoc(a.loc, b.loc) && inside(spanOf(b.loc), a.loc))) continue;
      out.push(...this.expand({ id: a.variableId, field: a.field }, fn, reason, seen, ctx));
    }
    return out;
  }
  private expand(p: Place, fn: string, reason: Reason, seen: Set<string>, ctx?: Ctx): Source[] {
    const v = this.m.variables[p.id];
    if (p.id === this.target || VISIBLE.has(v.scope)) return v.isConst ? [] : [{ ...p, reason, fn }];
    const key = `var:${keyOf(p)}:${ctx?.site.site ?? ''}`;
    if (seen.has(key)) return [];
    seen.add(key);
    const out: Source[] = [];
    for (const w of this.writesTo(p)) {
      const at = w.functionId!, inner = at === fn ? ctx : undefined;
      out.push(...this.valueOf(w, reason, seen, inner));
      out.push(...this.sources(at, this.itemAt(at, w.loc)?.guards.map((g) => g.at) ?? [], '条件', seen, inner));
    }
    if (v.scope === 'param' && v.ownerFunctionId) {
      const callee = v.ownerFunctionId;
      const sites = ctx && ctx.site.calleeId === callee ? [{ site: ctx.site, outer: ctx.parent }] : this.callers(callee).map((site) => ({ site, outer: undefined }));
      for (const { site, outer } of sites) {
        const arg = site.args?.find((a) => a.name === v.name) ?? site.args?.[v.paramIndex ?? -1];
        if (arg && (!arg.name || arg.name === v.name)) out.push(...this.sources(site.callerId, [arg.at], reason, seen, outer));
      }
    }
    return out;
  }
  /** 書き込みの右辺の元 */
  private valueOf(w: Access, reason: Reason, seen: Set<string>, ctx?: Ctx): Source[] {
    const fn = w.functionId!, item = this.itemAt(fn, w.loc);
    const from = this.assignOf(item, w.loc)?.from;
    if (from) return this.sources(fn, [from], reason, seen, ctx);
    // memcpy などは呼び出し全体が書き込みの場所になる
    const isCall = (this.calls.out.get(fn) ?? []).some((c) => sameLoc(c.loc, w.loc));
    return this.sources(fn, [isCall ? spanOf(w.loc) : item?.at ?? spanOf(w.loc)], reason, seen, ctx, isCall ? undefined : w.loc);
  }
  private assignOf(item: Item | undefined, loc: Loc) {
    if (item?.flow.k !== 'stmt') return undefined;
    return item.flow.assigns.filter((a) => a.at && inside(a.at, loc)).sort((a, b) => (smaller(a.at!, b.at!) ? -1 : 1))[0];
  }
  /** 値を返す文 */
  private returns(fn: string): Item[] {
    return this.items(fn).filter(({ flow }) => (flow.k === 'jump' && flow.type === 'return' && !/^return;?$/.test(flow.text)) || (flow.k === 'stmt' && !!flow.returns));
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
  /** fn が呼ばれるための条件(呼び出し元ごと) */
  callConditions(fn: string): Source[] {
    let out = this.guardCache.get(fn);
    if (out) return out;
    this.guardCache.set(fn, (out = []));
    for (const f of this.closure([fn])) {
      for (const site of this.callers(f)) {
        const guards = this.itemAt(site.callerId, site.loc)?.guards ?? [];
        if (guards.length) out.push(...this.sources(site.callerId, guards.map((g) => g.at), '条件', new Set()).map((s) => ({ ...s, fn: site.callerId })));
      }
    }
    return out;
  }
  event(a: Access): Event {
    let e = this.eventCache.get(a);
    if (e) return e;
    const fn = a.functionId!, item = this.itemAt(fn, a.loc), guards = item?.guards ?? [];
    const assign = this.assignOf(item, a.loc);
    const text = item && 'text' in item.flow ? item.flow.text.replace(/;$/, '') : '更新';
    e = {
      access: a, fn, flow: item?.flow, value: assign?.value ?? text, conds: guards.map((g) => g.text),
      own: [...this.valueOf(a, '値', new Set()), ...this.sources(fn, guards.map((g) => g.at), '条件', new Set())],
    };
    this.eventCache.set(a, e);
    return e;
  }
  /** 値を渡しているだけの関数も経路として出すため、値を返す関数を集める */
  suppliers(e: Event): string[] {
    const spans = e.flow && 'at' in e.flow && e.flow.at ? [e.flow.at] : [];
    const out = new Set<string>();
    const visit = (fn: string, at: Span[]): void => {
      for (const c of this.calls.out.get(fn) ?? []) {
        if (!c.calleeId || c.via === 'callback' || out.has(c.calleeId) || !at.some((s) => inside(s, c.loc)) || !this.returns(c.calleeId).length) continue;
        out.add(c.calleeId);
        visit(c.calleeId, this.returns(c.calleeId).map((r) => r.at));
      }
    };
    visit(e.fn, spans);
    // out = t の t が関数の戻り値だったとき
    const locals = new Set<string>();
    const follow = (fn: string, at: Span[]): void => {
      for (const a of this.acc.byFn.get(fn) ?? []) {
        const v = this.m.variables[a.variableId];
        if (!v || v.scope !== 'local' || a.kind === 'address' || a.kind === 'write' || locals.has(v.id) || !at.some((s) => inside(s, a.loc))) continue;
        locals.add(v.id);
        for (const w of this.writesTo({ id: v.id })) {
          const item = w.functionId === fn ? this.itemAt(fn, w.loc) : undefined;
          if (item) { visit(fn, [item.at]); follow(fn, [item.at]); }
        }
      }
    };
    follow(e.fn, spans);
    return [...out];
  }
}

function build(m: ProjectModel, t: Tracer, target: string, depth: number, maxSteps: number): TimingTrace {
  // ---- 変数をさかのぼる ----
  const nodes = new Map<string, Place & { depth: number }>([[target, { id: target, depth: 0 }]]);
  const events = new Map<Access, Event>(), beyond = new Set<string>();
  const queue = [...nodes.values()];
  for (let i = 0; i < queue.length; i++) {
    const n = queue[i];
    for (const w of t.writesTo(n)) {
      const e = t.event(w);
      events.set(w, e);
      for (const s of [...e.own, ...t.callConditions(e.fn)]) {
        const key = keyOf(s);
        if (nodes.has(key) || nodes.has(s.id)) continue;
        if (n.depth >= depth) { beyond.add(key); continue; }
        const next = { id: s.id, field: s.field, depth: n.depth + 1 };
        nodes.set(key, next);
        queue.push(next);
      }
    }
  }
  // 変数全体と、そのフィールドの両方があるときは全体にまとめる
  const places = [...nodes.values()].filter((p) => !p.field || ![...nodes.values()].some((q) => q !== p && q.id === p.id && (!q.field || p.field!.startsWith(`${q.field}.`))));
  const lanesOf = new Map<string, Place[]>();
  for (const p of places) lanesOf.set(p.id, [...(lanesOf.get(p.id) ?? []), p]);
  const lanes = (p: Place) => (lanesOf.get(p.id) ?? []).filter((q) => overlaps(p.field, q.field));

  // ---- 関係する関数 ----
  const writers = new Set([...events.values()].map((e) => e.fn));
  const relevant = t.closure(writers);
  for (const e of events.values()) for (const f of t.suppliers(e)) relevant.add(f);
  const byFlow = new Map<Flow, Event[]>(), loose = new Map<string, Event[]>();
  for (const e of events.values()) {
    if (e.flow) byFlow.set(e.flow, [...(byFlow.get(e.flow) ?? []), e]);
    else loose.set(e.fn, [...(loose.get(e.fn) ?? []), e]);
  }

  // ---- 起点ごとに実行順でたどる ----
  const seen = new Set<Event>();
  let truncated = false;
  type Part = { root: string; phase: 'init' | 'main' | 'loop'; steps: TimingStep[]; sources: Set<string>; writes: Set<string> };
  const parts: Part[] = [];
  const run = (root: string): void => {
    const steps: TimingStep[] = [{ stack: [root], writes: [] }];
    const stack = [root];
    /** 経路上の呼び出しが確実か(関数ポインタの候補などを通ると、変化も可能性になる) */
    const sure = [true];
    let boundary = -1, fresh = true;
    const write = (e: Event): void => {
      seen.add(e);
      const conds = t.callConditions(e.fn).filter((s) => s.fn !== e.fn && stack.includes(s.fn));
      const found = [...e.own, ...conds];
      for (const lane of lanes({ id: e.access.variableId, field: e.access.field })) {
        const key = keyOf(lane), causes = new Map<string, Reason>();
        for (const s of found) for (const l of lanes(s)) {
          const k = keyOf(l);
          if (k !== key && causes.get(k) !== '値') causes.set(k, s.reason);
        }
        const part = e.access.field && e.access.field !== lane.field ? `.${lane.field ? e.access.field.slice(lane.field.length + 1) : e.access.field}=` : '';
        steps.at(-1)!.writes.push({
          lane: key, value: part + e.value, cond: e.conds.at(-1), possible: e.access.certainty !== 'certain' || sure.includes(false),
          causes: [...causes].map(([k, reason]) => ({ lane: k, reason })),
        });
      }
      fresh = false;
    };
    const enterFn = (fn: string) => { const list = loose.get(fn); list?.forEach(write); };
    enterFn(root);
    const r = walkCalls(m, root, { maxDepth: Infinity }, {
      call: (_f, [site], recursive) => {
        if (recursive) return;
        stack.push(site.calleeId!);
        sure.push(site.certainty === 'certain');
        steps.push({ stack: [...stack], writes: [] });
        fresh = true;
        enterFn(site.calleeId!);
      },
      ret: () => { stack.pop(); sure.pop(); fresh = false; },
      open: (kind, label) => { if (kind === 'loop' && stack.length === 1 && boundary < 0 && INFINITE.test(label)) { boundary = steps.length; fresh = false; } },
      stmt: (_f, s) => {
        const list = byFlow.get(s);
        if (!list) return;
        if (!fresh || steps.at(-1)!.writes.length) steps.push({ stack: [...stack], writes: [] });
        list.forEach(write);
      },
    }, maxSteps * 4, (_f, s) => byFlow.has(s), (c) => !!c.calleeId && relevant.has(c.calleeId) && !isRegistration(m, c));
    truncated ||= r.truncated;
    const add = (phase: Part['phase'], list: TimingStep[]): boolean => {
      // 最後の変化より後ろは関係がない
      let end = list.length;
      while (end && !list[end - 1].writes.length) end--;
      if (!end) return false;
      const used = list.slice(0, end);
      if (used.length > 1 && !used[0].writes.length && used[0].stack.length === 1 && phase === 'loop') used.shift();
      parts.push({ root, phase, steps: used, sources: new Set(used.flatMap((s) => s.writes.flatMap((w) => w.causes.map((c) => c.lane)))), writes: new Set(used.flatMap((s) => s.writes.map((w) => w.lane))) });
      return true;
    };
    if (boundary < 0) add('main', steps);
    else { const init = add('init', steps.slice(0, boundary)); add(init ? 'loop' : 'main', steps.slice(boundary)); }
  };
  const order = (f: string) => ({ main: 0, isr: 1, task: 2 })[m.functions[f].entry?.kind as 'main'] ?? 3;
  const roots = [...relevant].filter((f) => m.functions[f].entry || !t.callers(f).some((c) => relevant.has(c.callerId)))
    .sort((a, b) => order(a) - order(b) || (a < b ? -1 : 1));
  roots.forEach(run);
  // 互いに呼び合うだけで起点が無い関数
  for (const e of events.values()) if (!seen.has(e) && !truncated) run(e.fn);

  // ---- 区間の順序: 初期化 → 原因を書く区間 → それを使う区間 ----
  const sorted = parts.filter((p) => p.phase === 'init');
  const rest = parts.filter((p) => p.phase !== 'init');
  while (rest.length) {
    const waits = (p: Part) => [...p.sources].filter((s) => rest.some((q) => q !== p && q.writes.has(s))).length;
    let best = 0;
    rest.forEach((p, i) => {
      const a = [waits(p), +p.writes.has(target)], b = [waits(rest[best]), +rest[best].writes.has(target)];
      if (a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])) best = i;
    });
    sorted.push(...rest.splice(best, 1));
  }
  const steps: TimingStep[] = [], segments: Segment[] = [];
  for (const p of sorted) {
    const f = m.functions[p.root], kind = f.entry?.kind ?? 'other';
    const name = `${kind === 'isr' ? '割り込み ' : kind === 'task' ? 'タスク ' : ''}${uniqueName(m, f)}`;
    segments.push({ label: name + (p.phase === 'init' ? ' 初期化' : p.phase === 'loop' ? ' ループ' : ''), kind, from: steps.length, to: steps.length + p.steps.length });
    steps.push(...p.steps);
  }
  const keys = places.map(keyOf);
  return { steps, segments, lanes: keys, fns: [...new Set(steps.flatMap((s) => s.stack))], depth, beyond: [...beyond].filter((k) => !lanes({ id: rootOf(k), field: fieldOf(k) }).length), truncated };
}

export function traceTiming(m: ProjectModel, target: string, opts: { maxDepth: number; maxSteps: number; maxLanes: number }): TimingTrace {
  const t = new Tracer(m, target);
  // 図に収まらないときは、さかのぼる段数を減らす(対象の変化を残すため)
  for (let depth = opts.maxDepth; ; depth--) {
    const r = build(m, t, target, depth, opts.maxSteps);
    if (depth <= 0 || (!r.truncated && r.steps.length <= opts.maxSteps && r.lanes.length <= opts.maxLanes && r.fns.length <= opts.maxLanes)) return r;
  }
}
