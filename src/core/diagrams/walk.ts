/** 起点の関数の制御フローを呼び出し順にたどる(シーケンス・タイミング・コミュニケーションの共通部) */
import type { CallSite, Flow, ProjectModel } from '../model';
import { callIndex, type DiagramOptions } from './common';

export interface Visitor {
  call?(from: string, sites: CallSite[], recursive: boolean): void;
  ret?(from: string, to: string): void;
  open?(kind: 'loop' | 'alt' | 'opt', label: string): void;
  branch?(label: string): void;
  close?(): void;
  stmt?(fnId: string, s: Flow): void;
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

export function walkCalls(m: ProjectModel, start: string, opts: DiagramOptions, v: Visitor, maxSteps: number, want?: (fnId: string, s: Flow) => boolean): { truncated: boolean; depthCut: boolean } {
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
        const sites = idx.bySite.get(`${file}:${i}`)?.filter((s) => s.callerId === fnId);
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
    const list = (flows: Flow[]): void => {
      for (const s of flows) {
        if (truncated) return;
        switch (s.k) {
          case 'stmt': case 'jump': v.stmt?.(fnId, s); calls(s.calls); break;
          case 'if': {
            calls(s.calls);
            v.stmt?.(fnId, s);
            const a = interesting(m, fnId, s.then, wanted), b = interesting(m, fnId, s.else, wanted);
            if (!a && !b) break;
            v.open?.('alt', a ? s.cond : `not (${s.cond})`);
            list(a ? s.then : s.else);
            if (a && b) { v.branch?.('それ以外'); list(s.else); }
            v.close?.();
            break;
          }
          case 'loop': {
            if (!interesting(m, fnId, s.body, wanted) && !s.calls.length) break;
            v.open?.('loop', s.cond);
            calls(s.calls);
            list(s.body);
            v.close?.();
            break;
          }
          case 'switch': {
            calls(s.calls);
            v.stmt?.(fnId, s);
            const cases = s.cases.filter((c) => interesting(m, fnId, c.body, wanted));
            if (!cases.length) break;
            v.open?.('alt', `${s.subject} == ${cases[0].label}`);
            cases.forEach((c, n) => { if (n) v.branch?.(`${s.subject} == ${c.label}`); list(c.body); });
            v.close?.();
            break;
          }
          case 'try': {
            list(s.body);
            for (const h of s.handlers) if (interesting(m, fnId, h.body, wanted)) { v.open?.('opt', h.label); list(h.body); v.close?.(); }
            list(s.final);
            break;
          }
        }
      }
    };
    list(m.flows[fnId] ?? []);
    stack.pop();
  };
  visitFn(start);
  return { truncated, depthCut };
}
