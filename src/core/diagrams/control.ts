/** アクティビティ図(フローチャート)と状態遷移図 */
import type { Diagram, Flow, Loc, ProjectModel } from '../model';
import { writes, fnName, Graph, placeName, plainText, withTitle, type DiagramOptions, type DiagramTarget, type Shape } from './common';

type From = { id: string; label: string };
/** return/throw・break・continue の行き先 */
interface Exits { ret: From[]; thrown: From[]; brk?: From[]; cont?: From[] }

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
  const emit = (flows: Flow[], ins: From[], to: Exits): From[] => {
    for (const s of flows) {
      switch (s.k) {
        case 'stmt': {
          const n = node(s.text, s.calls.length ? 'subroutine' : 'box', s.line);
          if (n) { connect(ins, n); ins = [{ id: n, label: '' }]; }
          break;
        }
        case 'if': {
          const d = node(s.cond, 'diamond', s.line);
          if (!d) { emit(s.then, [], to); emit(s.else, [], to); break; }
          connect(ins, d);
          ins = [...emit(s.then, [{ id: d, label: 'Yes' }], to), ...emit(s.else, [{ id: d, label: 'No' }], to)];
          break;
        }
        case 'loop': {
          const d = node(s.cond || 'ループ', 'hexagon', s.line);
          if (!d) { emit(s.body, [], to); break; }
          const inner: Exits = { ...to, brk: [], cont: [] };
          const body = s.body.filter((x) => !(x.k === 'stmt' && x.update));
          const update = s.body.filter((x) => x.k === 'stmt' && x.update);
          // 本体の出口と continue は、更新式を通って条件に戻る
          const back = (outs: From[]) => {
            const all = [...outs, ...inner.cont!];
            connect(all.length ? emit(update, all, to) : [], d);
          };
          if (s.doWhile) {
            const before = count;
            const head = node('do', 'round', s.line);
            if (head) connect(ins, head);
            back(emit(body, head && count > before ? [{ id: head, label: '' }] : ins, inner));
            if (head) g.edge(d, head, 'Yes');
          } else {
            connect(ins, d);
            back(emit(body, [{ id: d, label: 'Yes' }], inner));
          }
          ins = [...(s.cond === '無限ループ' ? [] : [{ id: d, label: 'No' }]), ...inner.brk!];
          break;
        }
        case 'switch': {
          const d = node(`switch ${s.subject}`, 'diamond', s.line);
          if (!d) break;
          connect(ins, d);
          const inner: Exits = s.exclusive ? to : { ...to, brk: [] };
          const ends: From[] = [];
          let fall: From[] = [];
          for (const c of s.cases) {
            const outs = emit(c.body, [{ id: d, label: c.label }, ...fall], inner);
            if (s.exclusive) ends.push(...outs);
            else fall = outs;
          }
          const hasDefault = s.cases.some((c) => c.label.includes('default') || c.label === '_');
          ins = [...ends, ...fall, ...(s.exclusive ? [] : inner.brk!), ...(hasDefault ? [] : [{ id: d, label: '該当なし' }])];
          break;
        }
        case 'try': {
          // finally があるときは、出口の種類ごとに finally を通してから外へ出る
          const own: Exits = s.final.length ? { ret: [], thrown: [], brk: to.brk && [], cont: to.cont && [] } : to;
          const thrown: From[] = [];
          const body = emit(s.body, ins, s.handlers.length ? { ...own, thrown } : own);
          let outs = body;
          if (s.handlers.length) {
            const d = body.length ? node('例外?', 'diamond', s.line) : undefined;
            if (d) connect(body, d);
            const caught = (label: string): From[] => [
              ...(d ? [{ id: d, label }] : []),
              ...thrown.map((t) => ({ id: t.id, label })),
              // 本体が正常に終わらず throw も書かれていない場合も、呼び出し先の例外で入り得る
              ...(!d && !thrown.length ? ins.map((t) => ({ id: t.id, label })) : []),
            ];
            outs = [...(d ? [{ id: d, label: 'なし' }] : []), ...s.handlers.flatMap((h) => emit(h.body, caught(h.label), own))];
          }
          if (!s.final.length) { ins = outs; break; }
          ins = outs.length ? emit(s.final, outs, to) : [];
          for (const kind of ['ret', 'thrown', 'brk', 'cont'] as const) {
            if (own[kind]?.length) to[kind]?.push(...emit(s.final, own[kind]!, to));
          }
          break;
        }
        case 'jump': {
          const n = node(s.text, 'flag', s.line);
          if (!n) break;
          connect(ins, n);
          const out = { id: n, label: '' };
          if (s.type === 'break') to.brk?.push(out);
          else if (s.type === 'continue') to.cont?.push(out);
          else if (s.type === 'return') to.ret.push(out);
          else if (s.type === 'throw') to.thrown.push(out);
          ins = [];
          break;
        }
      }
    }
    return ins;
  };
  const top: Exits = { ret: [], thrown: [] };
  const outs = emit(m.flows[fn.id] ?? [], [{ id: start, label: '' }], top);
  const stop = g.node('end', '終了', { shape: 'circle' });
  connect([...outs, ...top.ret, ...top.thrown], stop);
  g.limit(count, total);
  if (fn.isMacro) g.warnings.push('関数形式マクロの中身は展開しません');
  return g.flowchart('activity', `フローチャート: ${fnName(fn)}(複雑度 ${fn.complexity})`, 'TD');
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** 全体を囲む括弧を外す */
function unwrap(s: string): string {
  s = s.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0, i = 0;
    for (; i < s.length; i++) {
      if (s[i] === '(') depth++;
      else if (s[i] === ')' && --depth === 0) break;
    }
    if (i !== s.length - 1) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}
/** 括弧の外にある ||(or)/ &&(and)で分ける */
function split(s: string, op: 'or' | 'and'): string[] {
  const re = op === 'or' ? /^(\|\||\bor\b)/ : /^(&&|\band\b)/;
  const parts: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '(' || s[i] === '[') depth++;
    else if (s[i] === ')' || s[i] === ']') depth--;
    const m = depth ? null : re.exec(s.slice(i));
    if (m && (m[1].length === 2 && !/\w/.test(m[1]) || !/\w/.test(s[i - 1] ?? ''))) {
      parts.push(s.slice(from, i).trim());
      from = i + m[1].length;
      i = from - 1;
    }
  }
  parts.push(s.slice(from).trim());
  return parts;
}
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
    const bare = escapeRe(v.name);
    const qualified = `(?:[\\w\\]\\[]+(?:\\.|->))+${bare}`;
    // フィールドは `obj.name`、グローバルは名前そのもの(motor.state は state ではない)
    const name = v.scope === 'field' ? `(?:${qualified}|(?<![\\w.>])${bare})` : `(?<![\\w.>])${bare}`;
    const script = !/\.[ch]$/i.test(v.file);
    /** 代入先の文字列が対象の変数か。行の書き込み(変数 id)も合っていること */
    const assigns = (text: string, fnId: string, line: number): boolean => {
      const plain = new RegExp(`^${name}$`).test(text);
      // Python/JS の `モジュール.変数 = …`
      const viaModule = !plain && script && v.scope !== 'field' && new RegExp(`^\\w+\\.${bare}$`).test(text);
      return (plain || viaModule) && m.accesses.some((a) => a.functionId === fnId && a.variableId === id && writes(a) && !a.field && a.loc.line >= line && a.loc.line <= line + 3);
    };
    const isTarget = new RegExp(`^${name}$`);
    const left = new RegExp(`^${name}\\s*(===?|!==?|\\bis not\\b|\\bis\\b)\\s*([\\w."'\`-]+)$`);
    const right = new RegExp(`^([\\w."'\`-]+)\\s*(===?|!==?)\\s*${name}$`);
    const clean = (s: string) => s.replace(/^["'`](.*)["'`]$/, '$1');
    const compare = (cond: string): { value: string; negated: boolean } | undefined => {
      const c = unwrap(cond);
      const l = left.exec(c), r = l ? null : right.exec(c);
      if (!l && !r) return undefined;
      const op = l ? l[1] : r![2];
      return { value: clean(l ? l[2] : r![1]), negated: op.startsWith('!') || op === 'is not' };
    };
    /** 条件が「状態がこの中のどれか」だけを表すなら、その状態の一覧 */
    const statesOf = (cond: string): string[] | undefined => {
      const parts = split(unwrap(cond), 'or');
      if (parts.length > 1) {
        const all = parts.map(statesOf);
        return all.every(Boolean) ? all.flatMap((x) => x!) : undefined;
      }
      const hit = compare(parts[0]);
      return hit && !hit.negated ? [hit.value] : undefined;
    };
    const writers = new Set(m.accesses.filter((a) => a.variableId === id && writes(a) && a.functionId).map((a) => a.functionId!));
    for (const fnId of writers) {
      const fn = m.functions[fnId];
      const initial = ['__init__', 'constructor'].includes(fn.name);
      const walk = (flows: Flow[], from: string[] | undefined, guard: string): string[] | undefined => {
        for (const s of flows) {
          if (s.k === 'stmt') {
            for (const a of s.assigns) {
              if (!assigns(a.target, fnId, s.line)) continue;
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
            const conjuncts = split(unwrap(s.cond), 'and');
            const at2 = conjuncts.findIndex((c) => statesOf(c));
            const values = at2 < 0 ? undefined : statesOf(conjuncts[at2]);
            const rest = values ? conjuncts.filter((_, i) => i !== at2).join(' && ') : s.cond;
            walk(s.then, values ?? from, [guard, rest].filter(Boolean).join(' かつ '));
            const single = compare(s.cond);
            const otherwise = statesOf(s.cond) ? guard : single?.negated ? guard : [guard, `not ${s.cond}`].filter(Boolean).join(' かつ ');
            walk(s.else, single?.negated ? [single.value] : from, otherwise);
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
