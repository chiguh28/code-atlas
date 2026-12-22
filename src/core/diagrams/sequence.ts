/** シーケンス図・コミュニケーション図・相互作用概要図 */
import type { CallSite, Diagram, ProjectModel } from '../model';
import { fnName, fnNode, Graph, plainText, uniqueName, withTitle, type DiagramOptions, type DiagramTarget } from './common';
import { walkCalls } from './walk';

export function sequenceDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const start = m.functions[target.functionId!];
  const g = new Graph();
  const participants: string[] = [];
  const byFile = opts.participants === 'file';
  let dropped = false;
  const participant = (key: string, label: string, loc = m.functions[key]?.loc): string | undefined => {
    if (!g.has(key)) {
      if (participants.length >= opts.maxNodes) { dropped = true; return undefined; }
      participants.push(`  participant ${g.id(key, loc)} as ${plainText(label)}`);
    }
    return g.id(key);
  };
  const ofFn = (id: string) => {
    const f = m.functions[id];
    return byFile ? participant(`file:${f.file}`, f.file, { file: f.file, line: 0, col: 0, endLine: 0, endCol: 0 }) : participant(id, uniqueName(m, f), f.loc);
  };
  const lines: string[] = [];
  let depth = 1;
  const out = (s: string) => lines.push(`${'  '.repeat(depth)}${s}`);
  ofFn(start.id);
  const r = walkCalls(m, start.id, opts, {
    call: (from, [site], recursive) => {
      const a = ofFn(from);
      const to = site.calleeId ? ofFn(site.calleeId)
        : participant(site.via === 'functionPointer' ? 'ext:?' : 'ext:', site.via === 'functionPointer' ? '未解決(呼び先不明)' : '外部/未解決', site.loc);
      if (!a || !to) return;
      const name = site.calleeId ? fnName(m.functions[site.calleeId]) : site.calleeText;
      const marks = [site.via === 'callback' ? 'コールバック' : site.via === 'functionPointer' ? '関数ポインタ' : '', site.certainty === 'possible' ? '可能性' : site.certainty === 'unresolved' ? '未解決' : '', recursive ? '再帰' : ''].filter(Boolean);
      const arrow = site.via === 'callback' ? '--)' : site.certainty === 'certain' ? '->>' : '-->>';
      out(`${a}${arrow}${to}: ${plainText(`${name}()${marks.length ? ` [${marks.join('・')}]` : ''}`)}`);
    },
    open: (kind, label) => { out(`${kind} ${plainText(label)}`); depth++; },
    branch: (label) => { depth--; out(`else ${plainText(label)}`); depth++; },
    close: () => { depth--; out('end'); },
    exit: (from, type) => { const a = ofFn(from); if (a) out(`Note over ${a}: ${type}(ここで終了)`); },
  }, opts.maxNodes * 3);
  if (r.truncated || dropped) g.truncated = { shown: participants.length, total: participants.length + 1 };
  const notes: string[] = [];
  const first = g.id(byFile ? `file:${start.file}` : start.id);
  if (r.truncated || dropped) { notes.push(`  Note over ${first}: 上限を超えたため一部のみ表示`); g.warnings.push('上限を超えたため、呼び出しの一部を省略しています'); }
  if (r.depthCut) notes.push(`  Note over ${first}: 深さ ${opts.maxDepth} より先は省略`);
  return g.diagram('sequence', `シーケンス図: ${fnName(start)}`, withTitle(`シーケンス図: ${fnName(start)}`, ['sequenceDiagram', ...participants, ...notes, ...lines].join('\n')));
}

/** 番号付きの辺で表す */
export function communicationDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const start = m.functions[target.functionId!];
  const g = new Graph();
  const edges = new Map<string, { from: string; to: string; labels: string[]; certain: boolean }>();
  let n = 0;
  const node = (site: CallSite) => site.calleeId ? fnNode(g, m.functions[site.calleeId]) : g.node(`ext:${site.calleeText}`, `${site.calleeText}\n(外部/未解決)`, { cls: 'external' });
  fnNode(g, start, 'root');
  const r = walkCalls(m, start.id, opts, {
    call: (from, [site]) => {
      const key = site.calleeId ?? `ext:${site.calleeText}`;
      if (!g.has(key) && Object.keys(g.nodes).length >= opts.maxNodes) { g.truncated = { shown: opts.maxNodes, total: opts.maxNodes + 1 }; return; }
      const a = fnNode(g, m.functions[from]), b = node(site);
      const k = `${a}>${b}`;
      const e = edges.get(k) ?? { from: a, to: b, labels: [], certain: true };
      e.labels.push(`${++n}: ${site.calleeId ? fnName(m.functions[site.calleeId]) : site.calleeText}()`);
      e.certain &&= site.certainty === 'certain';
      edges.set(k, e);
    },
  }, opts.maxNodes * 3);
  for (const e of edges.values()) g.edge(e.from, e.to, e.labels.slice(0, 6).join(' / ') + (e.labels.length > 6 ? ' …' : ''), { dashed: !e.certain });
  if (r.truncated) g.warnings.push('上限を超えたため、呼び出しの一部を省略しています');
  return g.flowchart('communication', `コミュニケーション図: ${fnName(start)}`, opts.direction);
}

/** 入口ごとの処理の流れ */
export function overviewDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const all = Object.values(m.functions).filter((f) => !f.isMacro);
  let roots = target.functionId ? [m.functions[target.functionId]] : all.filter((f) => f.entry);
  if (!roots.length) {
    const called = new Set(m.calls.map((c) => c.calleeId));
    roots = all.filter((f) => !called.has(f.id) && m.calls.some((c) => c.callerId === f.id));
  }
  let used = 0, total = 0;
  roots.forEach((root, i) => {
    const steps: { label: string; loc: CallSite['loc'] }[] = [];
    walkCalls(m, root.id, { ...opts, maxDepth: 0 }, {
      call: (_f, [site]) => steps.push({ label: `${site.calleeId ? fnName(m.functions[site.calleeId]) : site.calleeText}()`, loc: site.calleeId ? m.functions[site.calleeId].loc : site.loc }),
      open: (kind, label) => steps.push({ label: `«${kind}» ${label}`, loc: root.loc }),
    }, 40);
    total += steps.length + 1;
    if (used + 1 >= opts.maxNodes) return;
    g.raw(`  subgraph sg${i}["${plainText(fnName(root))}"]`);
    let prev = fnNode(g, root, 'root');
    used++;
    steps.forEach((s, j) => {
      if (used >= opts.maxNodes) return;
      used++;
      const n = g.node(`${root.id}#${j}`, s.label, { shape: 'round', loc: s.loc });
      g.edge(prev, n);
      prev = n;
    });
    g.raw('  end');
  });
  g.limit(used, total);
  return g.flowchart('overview', '相互作用概要図', 'TD');
}
