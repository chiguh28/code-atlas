/** アクティビティ図(フローチャート)と状態遷移図 */
import type { Diagram, Flow, Loc, ProjectModel } from '../model';
import { writes, fnName, Graph, placeName, plainText, withTitle, type DiagramOptions, type DiagramTarget, type Shape } from './common';

type From = { id: string; label: string };
interface LoopCtx { breaks: From[]; continueTo?: string }

export function activityDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const fn = m.functions[target.functionId!];
  const g = new Graph();
  const at = (line: number): Loc => ({ file: fn.file, line, col: 0, endLine: line, endCol: 0 });
  let count = 0, total = 0, serial = 0;
  const node = (label: string, shape: Shape, line: number): string | undefined => {
    total++;
    if (count >= opts.maxNodes) return undefined;
    count++;
    return g.node(`s${serial++}`, label, { shape, loc: at(line) });
  };
  const connect = (ins: From[], to: string) => ins.forEach((f) => g.edge(f.id, to, f.label));
  const start = g.node('start', '開始', { shape: 'circle', loc: fn.loc });
  const end: From[] = [];
  const emit = (flows: Flow[], ins: From[], loop?: LoopCtx, brk?: From[]): From[] => {
    for (const s of flows) {
      switch (s.k) {
        case 'stmt': {
          const n = node(s.text, s.calls.length ? 'subroutine' : 'box', s.line);
          if (n) { connect(ins, n); ins = [{ id: n, label: '' }]; }
          break;
        }
        case 'if': {
          const d = node(s.cond, 'diamond', s.line);
          if (!d) { emit(s.then, [], loop, brk); emit(s.else, [], loop, brk); break; }
          connect(ins, d);
          ins = [...emit(s.then, [{ id: d, label: 'Yes' }], loop, brk), ...emit(s.else, [{ id: d, label: 'No' }], loop, brk)];
          break;
        }
        case 'loop': {
          const d = node(s.cond || 'ループ', 'hexagon', s.line);
          if (!d) { emit(s.body, [], loop, brk); break; }
          const ctx: LoopCtx = { breaks: [], continueTo: d };
          if (s.doWhile) {
            const before = count;
            const head = node('do', 'round', s.line);
            if (head) connect(ins, head);
            connect(emit(s.body, head && count > before ? [{ id: head, label: '' }] : ins, ctx, ctx.breaks), d);
            if (head) g.edge(d, head, 'Yes');
          } else {
            connect(ins, d);
            connect(emit(s.body, [{ id: d, label: 'Yes' }], ctx, ctx.breaks), d);
          }
          ins = [...(s.cond === '無限ループ' ? [] : [{ id: d, label: 'No' }]), ...ctx.breaks];
          break;
        }
        case 'switch': {
          const d = node(`switch ${s.subject}`, 'diamond', s.line);
          if (!d) break;
          connect(ins, d);
          const breaks: From[] = [];
          let fall: From[] = [];
          for (const c of s.cases) fall = emit(c.body, [{ id: d, label: c.label }, ...fall], loop, breaks);
          const hasDefault = s.cases.some((c) => c.label.includes('default') || c.label === '_');
          ins = [...fall, ...breaks, ...(hasDefault ? [] : [{ id: d, label: '該当なし' }])];
          break;
        }
        case 'try': {
          const body = emit(s.body, ins, loop, brk);
          let outs = body;
          if (s.handlers.length) {
            const d = node('例外?', 'diamond', s.line);
            if (d) {
              connect(body, d);
              outs = [{ id: d, label: 'なし' }, ...s.handlers.flatMap((h) => emit(h.body, [{ id: d, label: h.label }], loop, brk))];
            }
          }
          ins = emit(s.final, outs, loop, brk);
          break;
        }
        case 'jump': {
          const n = node(s.text, 'flag', s.line);
          if (!n) break;
          connect(ins, n);
          if (s.type === 'break' && brk) brk.push({ id: n, label: '' });
          else if (s.type === 'continue' && loop?.continueTo) g.edge(n, loop.continueTo);
          else if (s.type === 'return' || s.type === 'throw') end.push({ id: n, label: '' });
          ins = [];
          break;
        }
      }
    }
    return ins;
  };
  const outs = emit(m.flows[fn.id] ?? [], [{ id: start, label: '' }]);
  const stop = g.node('end', '終了', { shape: 'circle' });
  connect([...outs, ...end], stop);
  g.limit(count, total);
  if (fn.isMacro) g.warnings.push('関数形式マクロの中身は展開しません');
  return g.flowchart('activity', `フローチャート: ${fnName(fn)}(複雑度 ${fn.complexity})`, 'TD');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CONSTANT = /^(-?(0x)?[0-9a-fA-F]+[uUlL]*|"[^"]*"|'[^']*'|`[^`$]*`|true|false|True|False|None|null|NULL|[A-Z][A-Z0-9_]+|[A-Z]\w*[.]\w+)$/;

export function stateDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  // 対象: 変数。関数が指定されたら、その関数が定数を代入している変数を状態変数とみなす
  let id = target.variableId;
  if (!id && target.functionId) {
    const names = m.accesses.filter((a) => a.functionId === target.functionId && writes(a)).map((a) => a.variableId);
    const switches = JSON.stringify(m.flows[target.functionId] ?? []);
    id = names.find((n) => m.variables[n] && switches.includes(`"subject":"`) && new RegExp(`"subject":"[^"]*\\b${escapeRe(m.variables[n].name)}\\b`).test(switches))
      ?? names.find((n) => /state|mode|status|phase/i.test(m.variables[n]?.name ?? ''));
  }
  const v = id ? m.variables[id] : undefined;
  const transitions = new Map<string, { from: string; to: string; labels: Set<string> }>();
  const states = new Map<string, Loc>();
  const add = (from: string, to: string, label: string, loc: Loc) => {
    if (!states.has(to)) states.set(to, loc);
    if (from !== '[*]' && !states.has(from)) states.set(from, loc);
    const k = `${from}\n${to}`;
    const t = transitions.get(k) ?? { from, to, labels: new Set<string>() };
    t.labels.add(label);
    transitions.set(k, t);
  };
  if (v) {
    const name = `(?:[\\w\\]\\[]+(?:\\.|->))*${escapeRe(v.name)}`;
    const isTarget = new RegExp(`^${name}$`);
    const compare = new RegExp(`(?:^|[^\\w.>])${name}\\s*(===?|!==?|\\bis\\b)\\s*([\\w."'\`-]+)|([\\w."'\`-]+)\\s*(===?|!==?)\\s*${name}(?![\\w])`);
    const clean = (s: string) => s.replace(/^["'`](.*)["'`]$/, '$1');
    const writers = new Set(m.accesses.filter((a) => a.variableId === id && writes(a) && a.functionId).map((a) => a.functionId!));
    for (const fnId of writers) {
      const fn = m.functions[fnId];
      const initial = ['__init__', 'constructor'].includes(fn.name);
      const walk = (flows: Flow[], from: string[] | undefined, guard: string): string[] | undefined => {
        for (const s of flows) {
          if (s.k === 'stmt') {
            for (const a of s.assigns) {
              if (!isTarget.test(a.target)) continue;
              const to = CONSTANT.test(a.value) ? clean(a.value) : '(計算値)';
              const loc = { file: fn.file, line: s.line, col: 0, endLine: s.line, endCol: 0 };
              for (const f of from ?? [initial ? '[*]' : '(任意)']) add(f, to, `${fnName(fn)}${guard ? ` [${guard}]` : ''}`, loc);
              from = [to];
            }
          } else if (s.k === 'switch') {
            if (isTarget.test(s.subject)) {
              for (const c of s.cases) walk(c.body, c.label.split(' / ').map((l) => (l === 'default' || l === '_' ? '(その他)' : clean(l))), '');
              from = undefined;
            } else for (const c of s.cases) walk(c.body, from, `${s.subject} == ${c.label}`);
          } else if (s.k === 'if') {
            const hit = compare.exec(s.cond);
            const value = hit ? clean(hit[2] ?? hit[3]) : undefined;
            const negated = hit ? (hit[1] ?? hit[4]).startsWith('!') : false;
            const rest = hit ? s.cond.replace(hit[0], '').replace(/^[\s()]*(&&|\|\||and|or)\s*|\s*(&&|\|\||and|or)[\s()]*$/g, '').trim() : s.cond;
            const g2 = [guard, rest].filter(Boolean).join(' かつ ');
            walk(s.then, value !== undefined && !negated ? [value] : from, g2);
            walk(s.else, value !== undefined && negated ? [value] : from, value !== undefined ? guard : [guard, `not ${s.cond}`].filter(Boolean).join(' かつ '));
          } else if (s.k === 'loop') walk(s.body, from, guard);
          else if (s.k === 'try') { walk(s.body, from, guard); s.handlers.forEach((h) => walk(h.body, undefined, h.label)); walk(s.final, undefined, guard); }
        }
        return from;
      };
      walk(m.flows[fnId] ?? [], undefined, '');
    }
    if (v.init && CONSTANT.test(v.init)) add('[*]', clean(v.init), '初期値', v.loc);
  }
  const list = [...states];
  const shown = list.slice(0, opts.maxNodes);
  g.limit(shown.length, list.length);
  const lines = ['stateDiagram-v2'];
  for (const [s, loc] of shown) lines.push(`  state "${plainText(s)}" as ${g.id(s, loc)}`);
  for (const t of transitions.values()) {
    if (!g.has(t.to) || (t.from !== '[*]' && !g.has(t.from))) continue;
    const labels = [...t.labels];
    lines.push(`  ${t.from === '[*]' ? '[*]' : g.id(t.from)} --> ${g.id(t.to)} : ${plainText(labels.slice(0, 3).join(' / ') + (labels.length > 3 ? ' …' : ''))}`);
  }
  const name = id ? placeName(m, id) : '(状態変数なし)';
  if (!transitions.size) {
    g.warnings.push('定数の代入による状態遷移は見つかりませんでした');
    lines.push('  state "状態遷移は見つかりませんでした" as none');
  }
  if (g.note()) lines.push(`  state "${plainText(g.note()!)}" as trunc`);
  const title = `状態遷移図: ${name}`;
  return g.diagram('state', title, withTitle(title, lines.join('\n')));
}
