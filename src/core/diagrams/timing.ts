/** タイミングチャート(順序ベース。横軸は実行時間ではなくステップ) */
import type { Diagram, Loc, ProjectModel } from '../model';
import { callersClosure, fnName, Graph, placeName, plainText, uniqueName, withTitle, writes, type DiagramOptions, type DiagramTarget } from './common';
import { walkCalls } from './walk';

type Step = { fn: string; write?: { variableId: string; value: string } };
const xml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const MAX_STEPS = 80, MAX_LANES = 20;

function collectSteps(m: ProjectModel, start: string, opts: DiagramOptions, only?: string): { steps: Step[]; truncated: boolean } {
  const global = (id: string) => ['global', 'fileStatic', 'register'].includes(m.variables[id]?.scope);
  const byLine = new Map<string, string[]>();
  for (const a of m.accesses) {
    if (!a.functionId || !writes(a) || !(only ? a.variableId === only : global(a.variableId))) continue;
    const k = `${a.functionId}:${a.loc.line}`;
    const list = byLine.get(k) ?? [];
    if (!list.includes(a.variableId)) list.push(a.variableId);
    byLine.set(k, list);
  }
  const steps: Step[] = [{ fn: start }];
  const r = walkCalls(m, start, opts, {
    call: (_from, [site]) => { if (site.calleeId) steps.push({ fn: site.calleeId }); },
    ret: (_from, to) => { if (steps.at(-1)!.fn !== to) steps.push({ fn: to }); },
    stmt: (fnId, s) => {
      // 分岐やループの行は、中の文と重なるので代入文だけを数える
      if (s.k !== 'stmt' && s.k !== 'jump') return;
      for (const variableId of byLine.get(`${fnId}:${s.line}`) ?? []) {
        const value = s.k === 'stmt' && s.assigns.length === 1 ? s.assigns[0].value : '更新';
        steps.push({ fn: fnId, write: { variableId, value } });
      }
    },
  }, MAX_STEPS * 2, (fnId, s) => s.k === 'stmt' && byLine.has(`${fnId}:${s.line}`));
  return { steps, truncated: r.truncated };
}

export function timingDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const only = target.variableId;
  let starts: string[] = [];
  if (target.functionId) starts = [target.functionId];
  else {
    const writers = [...new Set(m.accesses.filter((a) => a.variableId === only && writes(a) && a.functionId).map((a) => a.functionId!))];
    // 呼び出し元側の関数を起点にして重複を避ける
    starts = writers.filter((w) => ![...callersClosure(m, [w])].some((c) => c !== w && writers.includes(c))).slice(0, 8);
  }
  let steps: Step[] = [], truncated = false;
  for (const s of starts) {
    const r = collectSteps(m, s, opts, only);
    steps.push(...r.steps);
    truncated ||= r.truncated;
  }
  const total = steps.length;
  steps = steps.slice(0, Math.min(MAX_STEPS, opts.maxNodes));
  const fnIds = [...new Set(steps.map((s) => s.fn))];
  const varIds = [...new Set([...(only ? [only] : []), ...steps.flatMap((s) => (s.write ? [s.write.variableId] : []))])];
  const fns = fnIds.slice(0, MAX_LANES), vars = varIds.slice(0, MAX_LANES);
  if (total > steps.length || truncated) g.truncated = { shown: steps.length, total: Math.max(total, steps.length + 1) };
  else if (fnIds.length + varIds.length > fns.length + vars.length) g.truncated = { shown: fns.length + vars.length, total: fnIds.length + varIds.length };

  // ---- SVG ----
  const LEFT = 200, W = 74, H = 40, TOP = 52;
  const width = LEFT + Math.max(steps.length, 1) * W + 20;
  const height = TOP + (fns.length + vars.length) * H + 30;
  const name = only ? placeName(m, only) : target.functionId ? fnName(m.functions[target.functionId]) : '';
  const title = `タイミングチャート: ${name}`;
  const svg: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="sans-serif" font-size="12">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="8" y="18" font-size="14" font-weight="bold" fill="#111">${xml(title)}(${NOTE_TEXT})</text>`,
    `<text x="8" y="34" fill="#555">横軸はステップ順(実行時間ではありません)${g.truncated ? ` / ${g.truncated.shown}/${g.truncated.total} 件を表示` : ''}</text>`,
  ];
  steps.forEach((_, i) => svg.push(`<line x1="${LEFT + i * W}" y1="${TOP - 6}" x2="${LEFT + i * W}" y2="${height - 30}" stroke="#e0e0e0"/><text x="${LEFT + i * W + 2}" y="${height - 14}" fill="#777">${i + 1}</text>`));
  const lane = (row: number, key: string, label: string, loc: Loc) => {
    const y = TOP + row * H;
    const n = g.id(key, loc);
    svg.push(`<g id="${n}" class="node"><text x="8" y="${y + H / 2 + 4}" fill="#111">${xml(short(label, 28))}</text></g>`, `<line x1="0" y1="${y + H}" x2="${width}" y2="${y + H}" stroke="#ddd"/>`);
    return y;
  };
  fns.forEach((id, row) => {
    const y = lane(row, id, `${uniqueName(m, m.functions[id])}()`, m.functions[id].loc);
    const lo = y + H - 8, hi = y + 8;
    let d = `M ${LEFT} ${lo}`;
    steps.forEach((s, i) => {
      const level = s.fn === id ? hi : lo;
      d += ` L ${LEFT + i * W} ${level} L ${LEFT + (i + 1) * W} ${level}`;
      if (s.fn === id) svg.push(`<rect x="${LEFT + i * W}" y="${hi}" width="${W}" height="${lo - hi}" fill="#bbdefb"/>`);
    });
    svg.push(`<path d="${d}" fill="none" stroke="#1565c0" stroke-width="1.5"/>`);
  });
  vars.forEach((id, row) => {
    const y = lane(fns.length + row, `v:${id}`, placeName(m, id), m.variables[id].loc);
    let from = 0, value = m.variables[id].init ?? '?';
    const box = (to: number) => {
      if (to <= from) return;
      const x = LEFT + from * W, w = (to - from) * W;
      svg.push(`<rect x="${x + 1}" y="${y + 9}" width="${w - 2}" height="${H - 18}" fill="#fff3e0" stroke="#e65100"/><text x="${x + 5}" y="${y + H / 2 + 4}" fill="#111">${xml(short(value, Math.max(2, Math.floor(w / 8))))}</text>`);
    };
    steps.forEach((s, i) => {
      if (s.write?.variableId !== id) return;
      box(i);
      from = i;
      value = s.write.value;
      svg.push(`<circle cx="${LEFT + i * W}" cy="${y + 9}" r="3" fill="#d32f2f"/>`);
    });
    box(steps.length);
  });
  if (!steps.length) svg.push(`<text x="8" y="${TOP + 12}" fill="#555">この変数を書き換える関数は見つかりませんでした</text>`);
  svg.push('</svg>');

  // ---- Mermaid(gantt で近似) ----
  const gantt = ['gantt', '  dateFormat x', '  axisFormat %L', `  todayMarker off`];
  const ranges = (match: (s: Step) => boolean) => {
    const out: [number, number][] = [];
    steps.forEach((s, i) => {
      if (!match(s)) return;
      const last = out.at(-1);
      if (last && last[1] === i) last[1] = i + 1;
      else out.push([i, i + 1]);
    });
    return out;
  };
  fns.forEach((id, k) => {
    gantt.push(`  section F${k + 1} ${plainText(uniqueName(m, m.functions[id]))}`);
    ranges((s) => s.fn === id).forEach(([a, b]) => gantt.push(`  実行 :${a}, ${b}`));
  });
  vars.forEach((id, k) => {
    gantt.push(`  section V${k + 1} ${plainText(placeName(m, id))}`);
    steps.forEach((s, i) => { if (s.write?.variableId === id) gantt.push(`  ${plainText(short(s.write.value, 24))} :milestone, ${i}, ${i}`); });
    if (!steps.some((s) => s.write?.variableId === id)) gantt.push('  変化なし :milestone, 0, 0');
  });
  if (!steps.length) gantt.push('  section -', '  該当なし :0, 1');
  return { ...g.diagram('timing', title, withTitle(title, gantt.join('\n'))), svg: svg.join('') };
}
const NOTE_TEXT = '静的解析による推定';
