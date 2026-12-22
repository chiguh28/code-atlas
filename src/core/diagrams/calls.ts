/** 呼び出しグラフ・影響範囲 */
import type { CallSite, Diagram, ProjectModel } from '../model';
import { accessIndex, callIndex, fnName, fnNode, Graph, placeLoc, placeName, writes, type DiagramOptions, type DiagramTarget } from './common';

const VIA: Record<CallSite['via'], string> = { direct: '', method: '', functionPointer: '関数ポインタ', callback: 'コールバック' };

/** 深さと件数の上限付きで幅優先にたどる。next は隣の id を返す。 */
function bfs(start: string[], next: (id: string) => string[], opts: DiagramOptions): { shown: Set<string>; total: number } {
  const depth = new Map(start.map((s) => [s, 0]));
  const queue = [...start];
  const shown = new Set<string>(start.slice(0, opts.maxNodes));
  while (queue.length) {
    const cur = queue.shift()!;
    for (const n of next(cur)) {
      if (depth.has(n)) continue;
      const d = depth.get(cur)! + 1;
      depth.set(n, d);
      queue.push(n);
      if (d <= opts.maxDepth && shown.size < opts.maxNodes && shown.has(cur)) shown.add(n);
    }
  }
  return { shown, total: depth.size };
}

const external = (name: string) => `ext:${name}`;

export function callGraph(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions, direction: 'callees' | 'callers' | 'both'): Diagram {
  const root = m.functions[target.functionId!];
  const idx = callIndex(m);
  const down = (id: string) => (idx.out.get(id) ?? []).map((c) => c.calleeId ?? external(c.calleeText));
  const up = (id: string) => (idx.in.get(id) ?? []).map((c) => c.callerId);
  const a = direction !== 'callers' ? bfs([root.id], down, opts) : undefined;
  const b = direction !== 'callees' ? bfs([root.id], up, opts) : undefined;
  const g = new Graph();
  const shown = new Set<string>([root.id]);
  for (const id of [...(a?.shown ?? []), ...(b?.shown ?? [])]) if (shown.size < opts.maxNodes) shown.add(id);
  g.limit(shown.size, new Set([...(a ? reachAll(root.id, down) : []), ...(b ? reachAll(root.id, up) : [])]).size);
  const node = (id: string): string => {
    const f = m.functions[id];
    return f ? fnNode(g, f, id === root.id ? 'root' : undefined) : g.node(id, `${id.slice(4)}\n(外部/未解決)`, { cls: id.includes('(') || id.includes('*') ? 'unresolved' : 'external' });
  };
  node(root.id);
  const seen = new Set<string>();
  for (const c of m.calls) {
    const callee = c.calleeId ?? external(c.calleeText);
    const downEdge = a && a.shown.has(c.callerId) && a.shown.has(callee);
    const upEdge = b && b.shown.has(c.callerId) && b.shown.has(callee);
    if (!(downEdge || upEdge) || !shown.has(c.callerId) || !shown.has(callee)) continue;
    const label = [VIA[c.via], c.certainty === 'possible' ? '可能性' : c.certainty === 'unresolved' ? (c.via === 'functionPointer' ? '未解決' : '') : ''].filter(Boolean).join('・');
    const key = `${c.callerId}|${callee}|${label}`;
    if (seen.has(key)) continue;
    seen.add(key);
    g.edge(node(c.callerId), node(callee), label, { dashed: c.certainty !== 'certain' });
  }
  const title = { callees: '呼び出しグラフ(呼ぶ先)', callers: '呼び出しグラフ(呼ぶ元)', both: '呼び出しグラフ' }[direction];
  return g.flowchart(direction === 'both' ? 'callBoth' : direction, `${title}: ${fnName(root)}`, opts.direction);
}

function reachAll(start: string, next: (id: string) => string[]): Set<string> {
  const seen = new Set([start]), queue = [start];
  while (queue.length) for (const n of next(queue.shift()!)) if (!seen.has(n)) { seen.add(n); queue.push(n); }
  return seen;
}

/** 変更の影響がおよぶ範囲: 呼び出し元と、書いた変数を読む側 */
export function impact(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const idx = callIndex(m);
  const g = new Graph();
  const global = (id: string) => ['global', 'fileStatic', 'register', 'field'].includes(m.variables[id]?.scope);
  const next = (key: string): { to: string; label: string; dashed: boolean }[] => {
    if (key.startsWith('v:')) {
      const id = key.slice(2);
      return (accessIndex(m).byVar.get(id) ?? []).filter((a) => a.functionId && a.kind !== 'write').map((a) => ({ to: a.functionId!, label: a.kind === 'address' ? 'アドレス取得' : '読む', dashed: a.certainty !== 'certain' }));
    }
    const callers = (idx.in.get(key) ?? []).map((c) => ({ to: c.callerId, label: '呼び出し元', dashed: c.certainty !== 'certain' }));
    const written = (accessIndex(m).byFn.get(key) ?? []).filter((a) => writes(a) && global(a.variableId)).map((a) => ({ to: `v:${a.variableId}`, label: '書く', dashed: a.certainty !== 'certain' }));
    return [...callers, ...written];
  };
  const rootKey = target.variableId ? `v:${target.variableId}` : target.functionId!;
  const node = (key: string): string => {
    const cls = key === rootKey ? 'root' : undefined;
    if (!key.startsWith('v:')) return fnNode(g, m.functions[key], cls);
    const id = key.slice(2);
    return g.node(key, placeName(m, id), { shape: 'cylinder', loc: placeLoc(m, id), cls });
  };
  // 変数が起点のときは、書く側も影響範囲に含める
  const first = target.variableId
    ? m.accesses.filter((a) => a.variableId === target.variableId && a.functionId && writes(a)).map((a) => ({ to: a.functionId!, label: '書く', dashed: a.certainty !== 'certain' }))
    : [];
  const depth = new Map([[rootKey, 0]]);
  const queue = [rootKey];
  const shown = new Set([rootKey]);
  const edges: { from: string; to: string; label: string; dashed: boolean }[] = [];
  while (queue.length) {
    const cur = queue.shift()!;
    for (const n of [...next(cur), ...(cur === rootKey ? first : [])]) {
      edges.push({ from: cur, ...n });
      if (depth.has(n.to)) continue;
      depth.set(n.to, depth.get(cur)! + 1);
      queue.push(n.to);
      if (depth.get(n.to)! <= opts.maxDepth && shown.size < opts.maxNodes && shown.has(cur)) shown.add(n.to);
    }
  }
  g.limit(shown.size, depth.size);
  node(rootKey);
  const seen = new Set<string>();
  for (const e of edges) {
    const k = `${e.from}|${e.to}|${e.label}`;
    if (!shown.has(e.from) || !shown.has(e.to) || seen.has(k)) continue;
    seen.add(k);
    g.edge(node(e.from), node(e.to), e.label, { dashed: e.dashed });
  }
  const name = target.variableId ? placeName(m, target.variableId) : fnName(m.functions[target.functionId!]);
  return g.flowchart('impact', `影響範囲: ${name}`, opts.direction);
}
