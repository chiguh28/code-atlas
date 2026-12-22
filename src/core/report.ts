/** 設計資料の一括出力(ファイルの内容を作る。画像化は webview が行う) */
import type { Diagram, ProjectModel } from './model';
import { buildDiagram, DEFAULT_OPTIONS, fnName, inScope, placeName, writes, type DiagramKind, type DiagramOptions, type DiagramTarget } from './diagrams';

export interface ReportDiagram { name: string; diagram: Diagram }
export interface Report { files: { path: string; content: string }[]; diagrams: ReportDiagram[] }
const MAX_PER_KIND = 30;

export function toCsv(rows: (string | number)[][]): string {
  const cell = (v: string | number) => {
    let s = String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return '﻿' + rows.map((r) => r.map(cell).join(',') + '\r\n').join('');
}
const toMarkdown = (rows: (string | number)[][]) => {
  const cell = (v: string | number) => String(v).replace(/[|\\`*_<>[\]]/g, '\\$&').replace(/\r?\n/g, ' ');
  const [head, ...body] = rows;
  return [`| ${head.map(cell).join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...body.map((r) => `| ${r.map(cell).join(' | ')} |`)].join('\n') + '\n';
};
const fileName = (s: string) => s.replace(/[^\p{L}\p{N}_.-]+/gu, '_').slice(0, 60);

export function functionRows(m: ProjectModel, scope?: string): (string | number)[][] {
  const fns = Object.values(m.functions).filter((f) => inScope(f.file, scope) && !f.isModule);
  return [['関数', 'ファイル', '行', '引数', '複雑度', '呼ぶ数', '呼ばれる数', '種別'], ...fns.map((f) => [
    fnName(f), f.file, f.loc.line + 1, f.params.map((p) => (p.type ? `${p.type} ${p.name}` : p.name)).join(', '), f.complexity,
    new Set(m.calls.filter((c) => c.callerId === f.id).map((c) => c.calleeId ?? c.calleeText)).size,
    new Set(m.calls.filter((c) => c.calleeId === f.id).map((c) => c.callerId)).size,
    f.isMacro ? 'マクロ' : f.entry ? f.entry.label : f.isStatic ? 'static' : f.className ? 'メソッド' : '関数',
  ])];
}

export function globalRows(m: ProjectModel, scope?: string): (string | number)[][] {
  const vars = Object.values(m.variables).filter((v) => inScope(v.file, scope) && (v.scope === 'global' || v.scope === 'fileStatic' || v.scope === 'register') && !v.aliasOf);
  return [['変数', 'ファイル', '型', 'volatile', '書く関数', '読む関数', '確実', '可能性'], ...vars.map((v) => {
    const list = m.accesses.filter((a) => a.variableId === v.id);
    const names = (pick: (a: (typeof list)[number]) => boolean) => [...new Set(list.filter(pick).map((a) => (a.functionId ? fnName(m.functions[a.functionId]) : '(初期化子)')))].join(' ');
    return [placeName(m, v.id), v.file, v.type ?? '', v.isVolatile ? 'volatile' : '', names(writes), names((a) => a.kind === 'read' || a.kind === 'readwrite'),
      list.filter((a) => a.certainty === 'certain').length, list.filter((a) => a.certainty === 'possible').length];
  })];
}

export function buildReport(m: ProjectModel, scope?: string, options: Partial<DiagramOptions> = {}): Report {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  const diagrams: ReportDiagram[] = [];
  const used = new Set<string>();
  const omitted: string[] = [];
  const add = (kind: DiagramKind, target: DiagramTarget, name: string) => {
    let base = fileName(name), unique = base;
    for (let i = 2; used.has(unique.toLowerCase()); i++) unique = `${base}_${i}`;
    used.add(unique.toLowerCase());
    diagrams.push({ name: unique, diagram: buildDiagram(m, kind, target, opts) });
  };
  for (const k of ['component', 'package', 'class', 'object', 'composite', 'overview', 'usecase', 'deployment', 'profile'] as const) add(k, { scope }, k);
  const each = <T>(label: string, list: T[], f: (x: T) => void) => {
    list.slice(0, MAX_PER_KIND).forEach(f);
    if (list.length > MAX_PER_KIND) omitted.push(`${label}: ${MAX_PER_KIND}/${list.length} 件を出力`);
  };
  const fns = Object.values(m.functions).filter((f) => inScope(f.file, scope) && !f.isMacro);
  each('入口ごとの呼び出しグラフとシーケンス図', fns.filter((f) => f.entry), (f) => {
    add('callees', { functionId: f.id }, `call_${f.name}`);
    add('sequence', { functionId: f.id }, `sequence_${f.name}`);
  });
  each('複雑な関数のフローチャート', fns.filter((f) => !f.isModule && f.complexity >= 4).sort((a, b) => b.complexity - a.complexity), (f) => add('activity', { functionId: f.id }, `flow_${f.name}`));
  const globals = Object.values(m.variables).filter((v) => inScope(v.file, scope) && ['global', 'fileStatic', 'register'].includes(v.scope) && !v.aliasOf && m.accesses.some((a) => a.variableId === v.id));
  each('グローバル変数の読み書き図', globals, (v) => add('access', { variableId: v.id }, `access_${v.name}`));
  each('ポインタ参照図', globals.filter((v) => m.accesses.some((a) => a.variableId === v.id && a.via === 'pointer') || m.pointsTo[v.id]), (v) => add('pointer', { variableId: v.id }, `pointer_${v.name}`));
  each('状態遷移図', globals.filter((v) => /state|mode|status|phase/i.test(v.name)), (v) => add('state', { variableId: v.id }, `state_${v.name}`));

  const fnRows = functionRows(m, scope), varRows = globalRows(m, scope);
  const warnings = [...m.warnings, ...omitted, ...m.failures.map((f) => `解析できなかったファイル: ${f.file}(${f.reason})`)];
  const readme = [
    '# 設計資料(Code Atlas)', '', '静的解析による推定です。実行時の動作を保証するものではありません。', '',
    '## 目次', '- [関数一覧](functions.md) / [CSV](functions.csv)', '- [グローバル変数一覧](globals.md) / [CSV](globals.csv)', '- [図](design.md)', '',
    '## 概要', `- ファイル: ${m.files.filter((f) => inScope(f, scope)).length}`, `- 関数: ${fnRows.length - 1}`, `- グローバル変数: ${varRows.length - 1}`, `- 図: ${diagrams.length}`, '',
    '## 警告', ...(warnings.length ? warnings.map((w) => `- ${w.replace(/[<>`*_]/g, '\\$&')}`) : ['- なし']), '',
  ].join('\n');
  const design = ['# 図', '', ...diagrams.flatMap(({ name, diagram }) => [
    `## ${diagram.title.replace(/[<>`*_[\]]/g, '\\$&')}`, '', `![${name}](diagrams/${name}.svg)`, '',
    ...diagram.warnings.map((w) => `> ${w}`), '', '<details><summary>Mermaid</summary>', '', '```mermaid', diagram.mermaid, '```', '', '</details>', '',
  ])].join('\n');
  return {
    diagrams,
    files: [
      { path: 'README.md', content: readme },
      { path: 'functions.csv', content: toCsv(fnRows) }, { path: 'functions.md', content: toMarkdown(fnRows) },
      { path: 'globals.csv', content: toCsv(varRows) }, { path: 'globals.md', content: toMarkdown(varRows) },
      { path: 'design.md', content: design },
      ...diagrams.map((d) => ({ path: `diagrams/${d.name}.mmd`, content: d.diagram.mermaid + '\n' })),
    ],
  };
}
