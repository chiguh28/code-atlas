/** クラス・オブジェクト・パッケージ・コンポーネント・複合構造・ユースケース・配置・プロファイル */
import type { ClassInfo, Diagram, FunctionInfo, ProjectModel } from '../model';
import { rootOf } from '../pointer';
import { fnName, fnNode, Graph, inScope, placeName, plainText, withTitle, type DiagramOptions, type DiagramTarget } from './common';

const member = (s: string) => plainText(s).replace(/[()（）]/g, ' ').trim() || '_';
const fileLoc = (file: string) => ({ file, line: 0, col: 0, endLine: 0, endCol: 0 });
const dir = (f: string) => (f.includes('/') ? f.slice(0, f.lastIndexOf('/')) : '.');

function classFinder(m: ProjectModel): (name: string, from: ClassInfo | { file: string }) => ClassInfo | undefined {
  const byName = new Map<string, ClassInfo[]>();
  for (const c of Object.values(m.classes)) byName.set(c.name, [...(byName.get(c.name) ?? []), c]);
  return (name, from) => { const l = byName.get(name); return l?.find((c) => c.file === from.file) ?? l?.[0]; };
}

function classText(g: Graph, lines: string[], id: string, title: string, stereotype: string | undefined, members: string[]): void {
  lines.push(`  class ${id}["${plainText(title)}"] {`);
  if (stereotype) lines.push(`    <<${stereotype}>>`);
  for (const x of members.slice(0, 20)) lines.push(`    ${x}`);
  if (members.length > 20) lines.push(`    ほか ${members.length - 20} 件`);
  lines.push('  }');
}

function classDiagramText(g: Graph, kind: string, title: string, lines: string[]): Diagram {
  const out = ['classDiagram', ...lines];
  if (g.note()) out.push(`  note "${plainText(g.note()!)}"`);
  if (lines.length === 0) out.push('  note "該当する要素がありません"');
  return g.diagram(kind, title, withTitle(title, out.join('\n')));
}

export function classDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const find = classFinder(m);
  const all = Object.values(m.classes);
  const list = all.filter((c) => inScope(c.file, target.scope));
  // 継承元・参照先は範囲外でも含める
  for (const c of [...list]) for (const n of [...c.bases, ...c.uses]) { const t = find(n, c); if (t && !list.includes(t)) list.push(t); }
  const shown = list.slice(0, opts.maxNodes);
  g.limit(shown.length, list.length);
  const lines: string[] = [];
  for (const c of shown) {
    const fields = c.fields.map((f) => (c.kind === 'enum' ? member(f.name) : `${f.isStatic ? '' : '+'}${member(`${f.type ?? f.typeName ?? ''}${f.isPointer ? ' ＊' : ''} ${f.name}${f.isArray ? ' ［］' : ''}`)}`));
    const methods = c.methodIds.map((id) => m.functions[id]).filter(Boolean).map((f) => `+${member(f.name)}()`);
    const stereotype = c.kind === 'class' ? undefined : c.kind === 'enum' ? 'enumeration' : c.kind;
    classText(g, lines, g.id(c.id, c.loc), c.name, stereotype, [...fields, ...methods]);
  }
  const done = new Set<string>();
  for (const c of shown) {
    for (const b of c.bases) {
      let t = find(b, c);
      if (!t) {
        if (!g.has(`ext:${b}`)) lines.push(`  class ${g.id(`ext:${b}`)}["${plainText(b)}(外部)"]`);
        lines.push(`  ${g.id(`ext:${b}`)} <|-- ${g.id(c.id)}`);
        continue;
      }
      if (g.has(t.id)) lines.push(`  ${g.id(t.id)} <|-- ${g.id(c.id)}`);
    }
    for (const u of c.uses) {
      const t = find(u, c);
      const k = `${c.id}>${t?.id}`;
      if (!t || t === c || !g.has(t.id) || done.has(k)) continue;
      done.add(k);
      lines.push(`  ${g.id(c.id)} --> ${g.id(t.id)}`);
    }
  }
  return classDiagramText(g, 'class', `クラス図${target.scope ? `: ${target.scope}` : ''}`, lines);
}

export function objectDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const find = classFinder(m);
  const all = Object.values(m.variables).filter((v) => inScope(v.file, target.scope) && (v.scope === 'global' || v.scope === 'fileStatic') && v.typeName && !v.aliasOf && find(v.typeName, v));
  const shown = all.slice(0, opts.maxNodes);
  g.limit(shown.length, all.length);
  const lines: string[] = [];
  for (const v of shown) {
    const cls = find(v.typeName!, v)!;
    classText(g, lines, g.id(v.id, v.loc), `${v.name}${v.isArray ? '［］' : ''} ： ${cls.name}`, 'object', cls.fields.map((f) => member(f.name)));
  }
  const done = new Set<string>();
  for (const [node, targets] of Object.entries(m.pointsTo)) {
    const from = rootOf(node);
    for (const t of targets) {
      const to = rootOf(t);
      const k = `${from}>${to}`;
      if (from !== to && g.has(from) && g.has(to) && !done.has(k)) { done.add(k); lines.push(`  ${g.id(from)} --> ${g.id(to)} : ${member(placeName(m, node))}`); }
    }
  }
  return classDiagramText(g, 'object', 'オブジェクト図(グローバルな実体)', lines);
}

/** ファイル間の依存(範囲内) */
function fileDeps(m: ProjectModel, scope?: string) {
  const files = m.files.filter((f) => inScope(f, scope));
  const set = new Set(files);
  return { files, deps: m.deps.filter((d) => set.has(d.from) && set.has(d.to)) };
}
const KIND = { import: '参照', call: '呼び出し', variable: '変数' } as const;

export function packageDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const { files, deps } = fileDeps(m, target.scope);
  const groups = new Map<string, string[]>();
  for (const f of files) groups.set(dir(f), [...(groups.get(dir(f)) ?? []), f]);
  const shown = [...groups].slice(0, opts.maxNodes);
  g.limit(shown.length, groups.size);
  for (const [d, list] of shown) {
    const names = list.slice(0, 12).map((f) => f.split('/').pop()!);
    if (list.length > 12) names.push(`ほか ${list.length - 12} 件`);
    g.node(d, `«package» ${d === '.' ? '(ルート)' : d}\n${names.join('\n')}`, { loc: fileLoc(list[0]) });
  }
  const edges = new Map<string, number>();
  for (const d of deps) if (dir(d.from) !== dir(d.to)) edges.set(`${dir(d.from)}\n${dir(d.to)}`, (edges.get(`${dir(d.from)}\n${dir(d.to)}`) ?? 0) + 1);
  for (const [k, n] of edges) {
    const [a, b] = k.split('\n');
    if (g.has(a) && g.has(b)) g.edge(g.id(a), g.id(b), `依存 ${n}`);
  }
  return g.flowchart('package', `パッケージ図${target.scope ? `: ${target.scope}` : ''}`, opts.direction);
}

export function componentDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const { files, deps } = fileDeps(m, target.scope);
  const shown = files.slice(0, opts.maxNodes);
  g.limit(shown.length, files.length);
  const groups = new Map<string, string[]>();
  for (const f of shown) groups.set(dir(f), [...(groups.get(dir(f)) ?? []), f]);
  let i = 0;
  for (const [d, list] of groups) {
    g.raw(`  subgraph sg${i++}["${plainText(d === '.' ? '(ルート)' : d)}"]`);
    for (const f of list) {
      const pub = Object.values(m.functions).filter((x) => x.file === f && !x.isStatic && !x.isModule && !x.isMacro && !x.className).map((x) => `+ ${x.name}()`);
      const lines = pub.slice(0, 8);
      if (pub.length > 8) lines.push(`ほか ${pub.length - 8} 件`);
      g.node(f, [`«component» ${f.split('/').pop()}`, ...lines].join('\n'), { loc: fileLoc(f) });
    }
    g.raw('  end');
  }
  const edges = new Map<string, Set<string>>();
  for (const d of deps) {
    const k = `${d.from}\n${d.to}`;
    edges.set(k, (edges.get(k) ?? new Set()).add(KIND[d.kind]));
  }
  for (const [k, kinds] of edges) {
    const [a, b] = k.split('\n');
    if (g.has(a) && g.has(b)) g.edge(g.id(a), g.id(b), [...kinds].join('・'), { dashed: !kinds.has('call') });
  }
  return g.flowchart('component', `コンポーネント図${target.scope ? `: ${target.scope}` : ''}`, opts.direction);
}

export function compositeDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const find = classFinder(m);
  const owners = Object.values(m.classes).filter((c) => inScope(c.file, target.scope) && c.kind !== 'enum' && c.fields.length);
  let used = 0, total = 0, i = 0;
  const links: [string, ClassInfo][] = [];
  for (const c of owners) {
    total += c.fields.length;
    if (used >= opts.maxNodes) continue;
    g.raw(`  subgraph ${g.id(c.id, c.loc)}["${plainText(`${c.name}`)}"]`);
    for (const f of c.fields) {
      if (used >= opts.maxNodes) break;
      used++;
      const n = g.node(`part${i++}`, `${f.name}${f.type || f.typeName ? ` : ${f.type ?? f.typeName}` : ''}${f.isPointer ? ' *' : ''}`, { loc: c.loc });
      const t = f.typeName ? find(f.typeName, c) : undefined;
      if (t && t !== c) links.push([n, t]);
    }
    g.raw('  end');
  }
  for (const [n, t] of links) if (g.has(t.id)) g.edge(n, g.id(t.id), '型');
  g.limit(used, total);
  return g.flowchart('composite', '複合構造図', opts.direction);
}

function entryFunctions(m: ProjectModel, scope?: string): { fns: FunctionInfo[]; guessed: boolean } {
  const all = Object.values(m.functions).filter((f) => inScope(f.file, scope) && !f.isMacro);
  const entries = all.filter((f) => f.entry);
  const called = new Set(m.calls.filter((c) => c.calleeId).map((c) => c.calleeId));
  const roots = all.filter((f) => !f.entry && !called.has(f.id) && !f.isStatic && !f.isModule);
  return { fns: [...entries, ...roots], guessed: !entries.length };
}

export function usecaseDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const { fns } = entryFunctions(m, target.scope);
  const shown = fns.slice(0, opts.maxNodes);
  g.limit(shown.length, fns.length);
  const actor = { isr: 'ハードウェア(割り込み)', task: 'スケジューラ', main: '起動', other: '利用者/外部' };
  for (const f of shown) {
    const kind = f.entry?.kind ?? 'other';
    const a = g.node(`actor:${kind}`, `«actor»\n${actor[kind]}`, { shape: 'box' });
    const u = g.node(f.id, fnName(f), { shape: 'stadium', loc: f.loc });
    g.edge(a, u);
  }
  return g.flowchart('usecase', 'ユースケース図(推定・要編集)', 'LR');
}

export function deploymentDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const { fns } = entryFunctions(m, target.scope);
  const entries = fns.filter((f) => f.entry).slice(0, opts.maxNodes);
  const registers = Object.values(m.variables).filter((v) => v.scope === 'register' && !v.aliasOf && inScope(v.file, target.scope));
  const regs = registers.slice(0, Math.max(0, opts.maxNodes - entries.length));
  g.limit(entries.length + regs.length, fns.filter((f) => f.entry).length + registers.length);
  g.raw('  subgraph node0["«device» 実行環境"]');
  if (!entries.length) g.node('app', `«artifact»\nアプリケーション\n${m.files.length} ファイル`);
  for (const f of entries) fnNode(g, f);
  g.raw('  end');
  if (regs.length) {
    g.raw('  subgraph node1["«device» 周辺回路(レジスタ)"]');
    for (const r of regs) g.node(r.id, `${r.name}${r.fixedAddress ? `\n${r.fixedAddress}` : ''}`, { shape: 'cylinder', loc: r.loc });
    g.raw('  end');
    const done = new Set<string>();
    for (const a of m.accesses) {
      const k = `${a.functionId}>${a.variableId}`;
      if (a.functionId && g.has(a.functionId) && g.has(a.variableId) && !done.has(k)) { done.add(k); g.edge(g.id(a.functionId), g.id(a.variableId)); }
    }
  }
  return g.flowchart('deployment', '配置図(推定・要編集)', 'LR');
}

export function profileDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const marks = new Map<string, { label: string; key: string; loc: FunctionInfo['loc'] }[]>();
  const add = (stereotype: string, key: string, label: string, loc: FunctionInfo['loc']) => marks.set(stereotype, [...(marks.get(stereotype) ?? []), { key, label, loc }]);
  for (const f of Object.values(m.functions).filter((x) => inScope(x.file, target.scope))) {
    if (f.entry) add({ isr: 'interrupt', task: 'task', main: 'main' }[f.entry.kind], f.id, fnName(f), f.loc);
    for (const d of f.decorators ?? []) add(`@${d.split('(')[0]}`, f.id, fnName(f), f.loc);
  }
  for (const c of Object.values(m.classes).filter((x) => inScope(x.file, target.scope))) for (const d of c.decorators ?? []) add(`@${d.split('(')[0]}`, c.id, c.name, c.loc);
  for (const v of Object.values(m.variables).filter((x) => inScope(x.file, target.scope))) {
    if (v.scope === 'register' && !v.aliasOf) add('register', v.id, v.name, v.loc);
    else if (v.isVolatile && v.scope !== 'field') add('volatile', v.id, v.name, v.loc);
  }
  let used = 0, total = 0;
  for (const [s, list] of marks) {
    total += list.length;
    if (used >= opts.maxNodes) continue;
    const st = g.node(`st:${s}`, `«stereotype»\n${s}`, { shape: 'hexagon' });
    for (const x of list) {
      if (used >= opts.maxNodes) break;
      used++;
      g.edge(g.node(x.key, x.label, { loc: x.loc }), st, '適用', { dashed: true });
    }
  }
  g.limit(used, total);
  return g.flowchart('profile', 'プロファイル図(推定・要編集)', 'LR');
}
