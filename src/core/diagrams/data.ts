/** 変数の読み書き図・ポインタ参照図 */
import type { Access, Diagram, PtrEdge, ProjectModel } from '../model';
import { rootOf } from '../pointer';
import { fnNode, Graph, placeLoc, placeName, sharedState, type DiagramOptions, type DiagramTarget } from './common';

const RED = 'stroke:#d32f2f,stroke-width:2px', BLUE = 'stroke:#1976d2,stroke-width:2px', GRAY = 'stroke:#757575';
const KIND = { read: '読', write: '書', readwrite: '読み書き', address: 'アドレス取得' } as const;
const EDGE: Record<PtrEdge['kind'], string> = { address: 'アドレス取得', assign: '代入', arg: '引数', return: '戻り値', init: '初期化', load: '読み出し', store: 'ポインタ書込' };

/** 行き先が分からないポインタ経由の書き込み(どの変数に当たるか分からないので、黙って省かない) */
function unresolvedWrites(m: ProjectModel, g: Graph, variableId: string, to: string): void {
  const v = m.variables[variableId];
  if (!v || v.scope === 'local' || v.scope === 'param') return;
  const list = m.accesses.filter((a) => a.certainty === 'unresolved' && a.kind !== 'read' && /\.[ch]$/i.test(a.loc.file) && /\.[ch]$/i.test(v.file));
  if (!list.length) return;
  const lines = list.slice(0, 8).map((a) => `${a.variableId.slice(11)} (${a.loc.file}:${a.loc.line + 1})`);
  if (list.length > 8) lines.push(`ほか ${list.length - 8} 件`);
  const n = g.node('unresolved', `未解決のポインタ書き込み ${list.length} 件\n${lines.join('\n')}`, { cls: 'unresolved', loc: list[0].loc });
  g.edge(n, to, '当たる可能性を否定できない', { dashed: true, style: GRAY });
}

export function accessDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const id = target.variableId!;
  const v = m.variables[id];
  const list = m.accesses.filter((a) => a.variableId === id);
  const g = new Graph();
  const marks = sharedState(m, id, list);
  const attrs = [v.type, v.isVolatile ? 'volatile' : ''].filter(Boolean).join(' ');
  const center = g.node(id, [placeName(m, id), attrs, ...marks].filter(Boolean).join('\n'), { shape: 'cylinder', loc: v.loc, cls: marks.length ? 'shared' : 'root' });
  // 関数と種別ごとにまとめる
  const groups = new Map<string, Access[]>();
  for (const a of list) {
    const k = `${a.functionId ?? ''}|${a.kind}|${a.via}|${a.certainty}`;
    const arr = groups.get(k);
    if (arr) arr.push(a);
    else groups.set(k, [a]);
  }
  const fns = new Set(list.map((a) => a.functionId ?? ''));
  const shown = new Set([...fns].slice(0, Math.max(1, opts.maxNodes - 1)));
  g.limit(shown.size + 1, fns.size + 1);
  for (const group of groups.values()) {
    const a = group[0];
    if (!shown.has(a.functionId ?? '')) continue;
    const fn = a.functionId ? m.functions[a.functionId] : undefined;
    const n = fn ? fnNode(g, fn) : g.node('toplevel', '初期化子\n(トップレベル)', { shape: 'flag', loc: a.loc });
    const fields = [...new Set(group.map((x) => x.field).filter(Boolean))].map((f) => `.${f}`).join(' ');
    const lines = [...new Set(group.map((x) => x.loc.line + 1))].slice(0, 5).join(',');
    const label = `${KIND[a.kind]}${a.via === 'pointer' ? '(ポインタ)' : a.via === 'macro' ? '(マクロ)' : ''}${a.certainty === 'possible' ? '?' : ''}${fields ? ` ${fields}` : ''} L${lines}`;
    const style = a.kind === 'read' ? BLUE : a.kind === 'address' ? GRAY : RED;
    if (a.kind === 'read') g.edge(center, n, label, { dashed: a.certainty !== 'certain', style });
    else g.edge(n, center, label, { dashed: a.certainty !== 'certain', style });
  }
  unresolvedWrites(m, g, id, center);
  if (!list.length) g.warnings.push('この変数への参照は見つかりませんでした');
  return g.flowchart('access', `変数の読み書き: ${placeName(m, id)}`, opts.direction);
}

export function pointerDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const id = target.variableId!;
  const g = new Graph();
  const mine = (node: string) => rootOf(node) === id;
  const incoming = new Map<string, PtrEdge[]>();
  for (const e of m.ptrEdges) {
    const a = incoming.get(e.to);
    if (a) a.push(e);
    else incoming.set(e.to, [e]);
  }
  const holds = (node: string, targets: Set<string>) => (m.pointsTo[node] ?? []).some((t) => targets.has(t));
  const own = new Set<string>([id]);
  for (const t of Object.values(m.pointsTo).flat()) if (mine(t)) own.add(t);
  // 上流: この変数(自身がポインタなら)の指し先がどこから来たか
  const pointees = new Set(Object.entries(m.pointsTo).filter(([p]) => mine(p)).flatMap(([, t]) => t));
  const nodes = new Set<string>([id]);
  const wanted: PtrEdge[] = [];
  // この変数を指しているもの
  for (const e of m.ptrEdges) {
    const toHolds = holds(e.to, own);
    if (toHolds && (own.has(e.from) || holds(e.from, own))) wanted.push(e);
  }
  const queue = Object.keys(m.pointsTo).filter(mine);
  const seen = new Set(queue);
  while (queue.length) {
    const cur = queue.shift()!;
    for (const e of incoming.get(cur) ?? []) {
      if (!(pointees.has(e.from) || holds(e.from, pointees))) continue;
      wanted.push(e);
      if (!seen.has(e.from)) { seen.add(e.from); queue.push(e.from); }
    }
  }
  for (const e of wanted) { nodes.add(e.from); nodes.add(e.to); }
  const shown = new Set([...nodes].slice(0, opts.maxNodes));
  const node = (n: string): string => {
    const fn = m.functions[n];
    if (fn) return fnNode(g, fn);
    const isPointer = !!m.pointsTo[n];
    return g.node(n, placeName(m, n), { shape: isPointer ? 'parallelogram' : 'cylinder', loc: placeLoc(m, n), cls: n === id ? 'root' : undefined });
  };
  node(id);
  const done = new Set<string>();
  for (const e of wanted) {
    const k = `${e.from}|${e.to}|${e.kind}`;
    if (done.has(k) || !shown.has(e.from) || !shown.has(e.to)) continue;
    done.add(k);
    const direct = (e.kind === 'arg' || e.kind === 'init') && !!m.pointsTo[e.to]?.includes(e.from);
    g.edge(node(e.from), node(e.to), `${direct ? 'アドレス取得→' : ''}${EDGE[e.kind]} L${e.loc.line + 1}`, { style: e.kind === 'address' ? GRAY : undefined });
  }
  // ポインタ経由の参照
  const refs = m.accesses.filter((a) => a.via === 'pointer' && a.functionId && (a.variableId === id ? true : !!a.pointerPath?.some(mine)));
  const merged = new Map<string, Access>();
  for (const a of refs) merged.set(`${a.pointerPath?.at(-1)}|${a.functionId}|${a.kind}|${a.variableId}|${a.certainty}`, a);
  for (const a of merged.values()) {
    const last = a.pointerPath?.at(-1);
    const fnKey = a.functionId!;
    if (!g.has(fnKey) && nodes.size >= opts.maxNodes) continue;
    nodes.add(fnKey);
    shown.add(fnKey);
    const fn = fnNode(g, m.functions[fnKey]);
    let from = node(id);
    if (last) { nodes.add(last); shown.add(last); from = node(last); }
    const text = `${KIND[a.kind]}${a.certainty === 'possible' ? '?' : ''} L${a.loc.line + 1}`;
    if (a.certainty === 'unresolved') {
      const u = g.node(`u:${a.variableId}:${a.functionId}`, `未解決\n${a.variableId.slice(11)}`, { cls: 'unresolved', loc: a.loc });
      g.edge(from, fn, '参照', { dashed: true });
      g.edge(fn, u, text, { dashed: true });
    } else {
      g.edge(from, fn, text, { dashed: a.certainty !== 'certain', style: a.kind === 'read' ? BLUE : a.kind === 'address' ? GRAY : RED });
      if (a.variableId !== id && last && mine(last)) g.edge(fn, node(a.variableId), '指し先', { dashed: true });
    }
  }
  unresolvedWrites(m, g, id, node(id));
  for (const n of shown) if (!m.functions[n]) node(n);
  g.limit(shown.size, nodes.size);
  if (!wanted.length && !refs.length) {
    g.warnings.push('この変数に関するポインタの参照は見つかりませんでした');
    g.node('none', 'ポインタの参照は見つかりませんでした', { cls: 'note' });
  }
  return g.flowchart('pointer', `ポインタ参照: ${placeName(m, id)}`, opts.direction);
}
