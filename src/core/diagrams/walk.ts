/** 起点の関数の制御フローを呼び出し順にたどる(シーケンス・タイミング・コミュニケーションの共通部) */
import type { CallSite, Flow, ProjectModel } from '../model';
import { callIndex, type DiagramOptions } from './common';

export interface Visitor {
  call?(from: string, sites: CallSite[], recursive: boolean): void;
  ret?(from: string, to: string): void;
  open?(kind: 'loop' | 'alt' | 'opt', label: string): void;
  branch?(label: string): void;
  close?(): void;
  /** 後ろに処理があるのに途中で抜ける */
  exit?(fnId: string, type: 'return' | 'throw'): void;
  stmt?(fnId: string, s: Flow): void;
}

type Switch = Extract<Flow, { k: 'switch' }>;
/** 必ず return / throw で抜ける */
function leaves(flows: Flow[]): boolean {
  const last = flows.at(-1);
  if (!last) return false;
  if (last.k === 'jump') return last.type === 'return' || last.type === 'throw';
  return last.k === 'if' && leaves(last.then) && leaves(last.else);
}
/** その並びの後ろへ進まない(return / throw / break / continue) */
export function exits(flows: Flow[]): boolean {
  const last = flows.at(-1);
  if (!last) return false;
  if (last.k === 'jump') return last.type !== 'goto';
  return last.k === 'if' && exits(last.then) && exits(last.else);
}
/** case の実際の流れ(break などで終わらなければ次の case の本体も続けて実行する) */
function caseBodies(s: Switch): { label: string; body: Flow[] }[] {
  if (s.exclusive) return s.cases;
  let next: Flow[] = [];
  const out = [...s.cases].reverse().map((c) => {
    const stops = c.body.at(-1)?.k === 'jump' || leaves(c.body);
    next = stops ? c.body : [...c.body, ...next];
    return { label: c.label, body: next };
  });
  return out.reverse();
}

/** 呼び出し(または代入)を含まない分岐は図に出さない */
function interesting(m: ProjectModel, fnId: string, flows: Flow[], want?: (s: Flow) => boolean): boolean {
  return flows.some((s) => {
    if (want?.(s)) return true;
    if ('calls' in s && s.calls.length) return true;
    switch (s.k) {
      case 'if': return interesting(m, fnId, [...s.then, ...s.else], want);
      case 'loop': return interesting(m, fnId, s.body, want);
      case 'switch': return s.cases.some((c) => interesting(m, fnId, c.body, want));
      case 'try': return interesting(m, fnId, [...s.body, ...s.final, ...s.handlers.flatMap((h) => h.body)], want);
      default: return false;
    }
  });
}

export function walkCalls(m: ProjectModel, start: string, opts: Pick<DiagramOptions, 'maxDepth'>, v: Visitor, maxSteps: number, want?: (fnId: string, s: Flow) => boolean, enter?: (site: CallSite) => boolean): { truncated: boolean; depthCut: boolean } {
  const idx = callIndex(m);
  let steps = 0, truncated = false, depthCut = false;
  const stack: string[] = [];
  const visitFn = (fnId: string): void => {
    stack.push(fnId);
    const file = m.functions[fnId].file;
    const wanted = want && ((s: Flow) => want(fnId, s));
    const calls = (indices: number[]) => {
      for (const i of indices) {
        if (steps >= maxSteps) { truncated = true; return; }
        const sites = idx.bySite.get(`${file}:${i}`)?.filter((s) => s.callerId === fnId && (!enter || enter(s)));
        if (!sites?.length) continue;
        // 呼び出し先が複数ある場合は alt にする
        if (sites.length > 1) v.open?.('alt', `呼び出し先の候補 ${sites.length} 件`);
        sites.forEach((site, n) => {
          if (n) v.branch?.('または');
          steps++;
          const to = site.calleeId;
          const recursive = !!to && stack.includes(to);
          v.call?.(fnId, [site], recursive);
          if (!to || recursive) return;
          if (stack.length > opts.maxDepth) { depthCut ||= !!idx.out.get(to)?.length; }
          else visitFn(to);
          v.ret?.(to, fnId);
        });
        if (sites.length > 1) v.close?.();
      }
    };
    /** nested: 分岐やループの中 / followed: この並びの後ろにも呼び出しがある */
    const list = (flows: Flow[], nested: boolean, followed: boolean): void => {
      for (let at = 0; at < flows.length; at++) {
        const s = flows[at];
        if (truncated) return;
        const rest = flows.slice(at + 1);
        const after = followed || interesting(m, fnId, rest, wanted);
        // 後ろに処理があるときは、途中の return も図に出す
        const shown = after ? (x: Flow) => (x.k === 'jump' && (x.type === 'return' || x.type === 'throw')) || !!wanted?.(x) : wanted;
        switch (s.k) {
          // 呼び出しは、その文の代入より先に動く
          case 'stmt': calls(s.calls); v.stmt?.(fnId, s); break;
          case 'jump':
            calls(s.calls);
            v.stmt?.(fnId, s);
            if (nested && followed && (s.type === 'return' || s.type === 'throw')) v.exit?.(fnId, s.type);
            break;
          case 'if': {
            calls(s.calls);
            v.stmt?.(fnId, s);
            const early = leaves(s.then) !== leaves(s.else);
            // 片方が必ず抜けるなら、後ろの処理はもう片方の枠に入れる
            if (early && interesting(m, fnId, rest, wanted)) {
              const [gone, stay] = leaves(s.then) ? [s.then, s.else] : [s.else, s.then];
              v.open?.('alt', leaves(s.then) ? s.cond : `not (${s.cond})`);
              list(gone, true, true);
              v.branch?.('それ以外');
              list([...stay, ...rest], true, followed);
              v.close?.();
              return;
            }
            const a = interesting(m, fnId, s.then, shown), b = interesting(m, fnId, s.else, shown);
            if (!a && !b) break;
            v.open?.('alt', a ? s.cond : `not (${s.cond})`);
            list(a ? s.then : s.else, true, after);
            if (a && b) { v.branch?.('それ以外'); list(s.else, true, after); }
            v.close?.();
            break;
          }
          case 'loop': {
            if (!interesting(m, fnId, s.body, shown) && !s.calls.length && !wanted?.(s)) break;
            v.open?.('loop', s.cond);
            calls(s.calls);
            v.stmt?.(fnId, s);
            list(s.body, true, after);
            v.close?.();
            break;
          }
          case 'switch': {
            calls(s.calls);
            v.stmt?.(fnId, s);
            const cases = caseBodies(s).filter((c) => interesting(m, fnId, c.body, shown));
            if (!cases.length) break;
            v.open?.('alt', `${s.subject} == ${cases[0].label}`);
            cases.forEach((c, n) => { if (n) v.branch?.(`${s.subject} == ${c.label}`); list(c.body, true, after); });
            v.close?.();
            break;
          }
          case 'try': {
            list(s.body, nested, after || s.final.length > 0);
            for (const h of s.handlers) if (interesting(m, fnId, h.body, shown)) { v.open?.('opt', h.label); list(h.body, true, after || s.final.length > 0); v.close?.(); }
            list(s.final, nested, after);
            break;
          }
        }
      }
    };
    list(m.flows[fnId] ?? [], false, false);
    stack.pop();
  };
  visitFn(start);
  return { truncated, depthCut };
}
