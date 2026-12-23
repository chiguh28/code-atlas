/**
 * タイミングチャート(順序ベース。横軸は実行時間ではなくステップ)
 * 関数が対象: その関数から呼び出し順にたどる。変数が対象: 書き込みから原因をさかのぼる(backtrace.ts)。
 */
import type { Diagram, Loc, ProjectModel } from '../model';
import { fieldOf, rootOf } from '../pointer';
import { traceTiming, type Segment, type TimingStep } from './backtrace';
import { accessIndex, fnName, Graph, placeName, plainText, uniqueName, withTitle, writes, type DiagramOptions, type DiagramTarget } from './common';
import { walkCalls } from './walk';

const xml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c]!);
const short = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const MAX_STEPS = 80, MAX_LANES = 20;

const NOTE_TEXT = '静的解析による推定';
const COLORS: Record<Segment['kind'], string> = { main: '#e8f5e9', isr: '#ffebee', task: '#e3f2fd', other: '#f5f5f5' };

/** 関数から順にたどる */
function collectSteps(m: ProjectModel, start: string, opts: DiagramOptions): { steps: TimingStep[]; truncated: boolean } {
  const byLine = new Map<string, string[]>();
  for (const a of m.accesses) {
    if (!a.functionId || !writes(a) || !['global', 'fileStatic', 'register'].includes(m.variables[a.variableId]?.scope)) continue;
    const k = `${a.functionId}:${a.loc.line}`;
    const list = byLine.get(k) ?? [];
    if (!list.includes(a.variableId)) list.push(a.variableId);
    byLine.set(k, list);
  }
  const steps: TimingStep[] = [{ stack: [start], writes: [] }];
  const r = walkCalls(m, start, opts, {
    call: (_from, [site]) => { if (site.calleeId) steps.push({ stack: [site.calleeId], writes: [] }); },
    ret: (_from, to) => { if (steps.at(-1)!.stack[0] !== to) steps.push({ stack: [to], writes: [] }); },
    stmt: (fnId, s) => {
      // 分岐やループの行は、中の文と重なるので代入文だけを数える
      if (s.k !== 'stmt' && s.k !== 'jump') return;
      for (const lane of byLine.get(`${fnId}:${s.line}`) ?? []) {
        const value = s.k === 'stmt' && s.assigns.length === 1 ? s.assigns[0].value : '更新';
        steps.push({ stack: [fnId], writes: [{ lane, value, possible: false, causes: [] }] });
      }
    },
  }, MAX_STEPS * 2, (fnId, s) => s.k === 'stmt' && byLine.has(`${fnId}:${s.line}`));
  return { steps, truncated: r.truncated };
}

export function timingDiagram(m: ProjectModel, target: DiagramTarget, opts: DiagramOptions): Diagram {
  const g = new Graph();
  const maxSteps = Math.min(MAX_STEPS, opts.maxNodes);
  const only = target.functionId ? undefined : target.variableId;
  let steps: TimingStep[] = [], segments: Segment[] = [], truncated = false, laneIds: string[], subtitle = '横軸はステップ順(実行時間ではありません)';
  if (only) {
    const t = traceTiming(m, only, { maxDepth: opts.maxDepth, maxSteps, maxLanes: MAX_LANES });
    ({ steps, segments, truncated } = t);
    laneIds = t.lanes;
    subtitle += ' / 変数の値と実行条件の元を、書き込みからさかのぼって表示';
    if (t.depth < opts.maxDepth) g.warnings.push(`図に収めるため、さかのぼる深さを ${opts.maxDepth} から ${t.depth} に減らしました`);
    if (t.beyond.length) g.warnings.push(`深さ ${t.depth} で止めたため、その先の変数は追っていません: ${t.beyond.slice(0, 10).map((k) => placeName(m, k)).join(', ')}${t.beyond.length > 10 ? ` ほか ${t.beyond.length - 10} 件` : ''}`);
    if (t.limited) g.warnings.push('関係する呼び出しや引数が多いため、値と条件の元を途中までしか追っていません');
    const name = m.variables[only].name;
    g.warnings.push(...m.warnings.filter((w) => w.includes('関数形式マクロ') && new RegExp(`[ ,]${name.replace(/\W/g, '')}[ ,]`).test(w)).slice(0, 3));
    if (/\.[ch]$/i.test(m.variables[only].file)) {
      const lost = accessIndex(m).unresolved.filter((a) => writes(a) && /\.[ch]$/i.test(a.loc.file));
      if (lost.length) g.warnings.push(`行き先が未解決のポインタ書き込み ${lost.length} 件は、この図に含まれていません(${lost.slice(0, 5).map((a) => `${a.loc.file}:${a.loc.line + 1}`).join(', ')})`);
    }
    g.warnings.push('割り込みやタスクの間の前後は、原因 → 結果の順に並べた推定です。実際の割り込み時期は表しません');
  } else {
    if (target.functionId) ({ steps, truncated } = collectSteps(m, target.functionId, opts));
    laneIds = [...new Set(steps.flatMap((s) => s.writes.map((w) => w.lane)))];
  }
  const total = steps.length;
  steps = steps.slice(0, maxSteps);
  segments = segments.filter((s) => s.from < steps.length).map((s) => ({ ...s, to: Math.min(s.to, steps.length) }));
  const fnIds = [...new Set(steps.flatMap((s) => s.stack))];
  const fns = fnIds.slice(0, MAX_LANES), vars = laneIds.slice(0, MAX_LANES);
  if (total > steps.length || truncated) g.truncated = { shown: steps.length, total: Math.max(total, steps.length + 1) };
  else if (fnIds.length + laneIds.length > fns.length + vars.length) g.truncated = { shown: fns.length + vars.length, total: fnIds.length + laneIds.length };

  // ---- SVG ----
  const LEFT = 200, W = only ? 104 : 74, H = 40, VH = only ? 54 : H, TOP = only ? 74 : 52;
  const width = Math.max(LEFT + Math.max(steps.length, 1) * W + 20, only ? 720 : 0);
  const bottom = TOP + fns.length * H + vars.length * VH, height = bottom + 30 + (only ? 20 : 0);
  const name = only ? placeName(m, only) : target.functionId ? fnName(m.functions[target.functionId]) : '';
  const title = `タイミングチャート: ${name}`;
  const x = (i: number) => LEFT + i * W;
  const svg: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="sans-serif" font-size="12">`,
    `<rect width="${width}" height="${height}" fill="#ffffff"/>`,
    `<text x="8" y="18" font-size="14" font-weight="bold" fill="#111">${xml(title)}(${NOTE_TEXT})</text>`,
    `<text x="8" y="34" fill="#555">${subtitle}${g.truncated ? ` / ${g.truncated.shown}/${g.truncated.total} 件を表示` : ''}</text>`,
  ];
  for (const s of segments) {
    const w = (s.to - s.from) * W;
    svg.push(`<g><title>${xml(s.label)}</title><rect x="${x(s.from)}" y="46" width="${w}" height="${bottom - 46}" fill="${COLORS[s.kind]}" fill-opacity="0.45"/><rect x="${x(s.from) + 1}" y="46" width="${w - 2}" height="20" fill="${COLORS[s.kind]}" stroke="#9e9e9e"/><text x="${x(s.from) + 5}" y="60" font-weight="bold" fill="#333">${xml(short(s.label, Math.floor((w - 8) / 9)))}</text></g>`);
  }
  steps.forEach((_, i) => svg.push(`<line x1="${x(i)}" y1="${TOP - 6}" x2="${x(i)}" y2="${bottom}" stroke="#e0e0e0"/><text x="${x(i) + 2}" y="${bottom + 16}" fill="#777">${i + 1}</text>`));
  const lane = (y: number, h: number, key: string, label: string, loc: Loc, isTarget = false) => {
    const n = g.id(key, loc);
    if (isTarget) svg.push(`<rect class="target" x="0" y="${y + 1}" width="${LEFT - 4}" height="${h - 2}" fill="#fff59d"/>`);
    svg.push(`<g id="${n}" class="node"><title>${xml(label)}</title><text x="8" y="${y + h / 2 + 4}" fill="#111"${isTarget ? ' font-weight="bold"' : ''}>${xml(short(label, 28))}</text></g>`, `<line x1="0" y1="${y + h}" x2="${width}" y2="${y + h}" stroke="#ddd"/>`);
  };
  fns.forEach((id, row) => {
    const y = TOP + row * H;
    lane(y, H, id, uniqueName(m, m.functions[id]).replace(/\(|$/, (c) => `()${c}`), m.functions[id].loc);
    const lo = y + H - 8, hi = y + 8;
    let d = `M ${LEFT} ${lo}`;
    steps.forEach((s, i) => {
      const active = s.stack.at(-1) === id, waiting = !active && s.stack.includes(id);
      const level = active || waiting ? hi : lo;
      d += ` L ${x(i)} ${level} L ${x(i + 1)} ${level}`;
      if (active || waiting) svg.push(`<rect x="${x(i)}" y="${hi}" width="${W}" height="${lo - hi}" fill="${active ? '#90caf9' : '#e3f2fd'}"/>`);
    });
    svg.push(`<path d="${d}" fill="none" stroke="#1565c0" stroke-width="1.5"/>`);
  });
  const varY = new Map(vars.map((id, row) => [id, TOP + fns.length * H + row * VH]));
  vars.forEach((id) => {
    const y = varY.get(id)!, v = m.variables[rootOf(id)];
    lane(y, VH, `v:${id}`, placeName(m, id), v.loc, id === only);
    const changed = steps.some((s) => s.writes.some((w) => w.lane === id));
    let from = 0, value = (fieldOf(id) ? undefined : v.init) ?? '?', cond = changed || !only ? '' : 'この範囲では変化なし(外部入力など)', full = value;
    const box = (to: number) => {
      if (to <= from) return;
      const w = (to - from) * W, chars = Math.max(2, Math.floor((w - 8) / 7));
      svg.push(`<g><title>${xml(full)}</title><rect x="${x(from) + 1}" y="${y + 9}" width="${w - 2}" height="22" fill="${id === only ? '#ffe082' : '#fff3e0'}" stroke="#e65100"/><text x="${x(from) + 5}" y="${y + 24}" fill="#111">${xml(short(value, chars))}</text>${cond ? `<text x="${x(from) + 5}" y="${y + 44}" font-size="10" fill="#6a1b9a">${xml(short(cond, Math.floor((w - 8) / 5.5)))}</text>` : ''}</g>`);
    };
    steps.forEach((s, i) => s.writes.filter((w) => w.lane === id).forEach((w) => {
      box(i);
      from = i;
      value = w.value + (w.possible ? ' ?' : '');
      cond = w.cond ? `if ${w.cond}` : '';
      full = [`${placeName(m, id)} = ${w.value}${w.possible ? '(可能性)' : ''}`, cond, ...w.causes.map((c) => `${c.reason}の元: ${placeName(m, c.lane)}`)].filter(Boolean).join('\n');
      svg.push(`<circle cx="${x(i)}" cy="${y + 9}" r="3.5" fill="${w.possible ? '#ffffff' : '#d32f2f'}" stroke="#d32f2f"/>`);
    }));
    box(steps.length);
  });
  // 原因の変数 → 変化した変数
  steps.forEach((s, i) => s.writes.forEach((w) => {
    const to = varY.get(w.lane);
    w.causes.forEach((c, k) => {
      const at = varY.get(c.lane);
      if (to === undefined || at === undefined) return;
      const px = x(i + 1) - 10 - (k % 5) * 7, y1 = at > to ? at + 9 : at + 31, y2 = at > to ? to + 31 : to + 9, dir = y2 > y1 ? -6 : 6;
      const color = c.reason === '値' ? '#2e7d32' : '#6a1b9a';
      svg.push(`<g class="cause"><title>${xml(`${placeName(m, c.lane)} → ${placeName(m, w.lane)}(${c.reason})`)}</title><path d="M ${px} ${y1} L ${px} ${y2} M ${px - 3} ${y2 + dir} L ${px} ${y2} L ${px + 3} ${y2 + dir}" fill="none" stroke="${color}" stroke-width="1.5"${c.reason === '条件' ? ' stroke-dasharray="4 3"' : ''}/></g>`);
    });
  }));
  if (only && steps.length) svg.push(`<text x="8" y="${height - 10}" font-size="11" fill="#555">濃い青=実行中 / 薄い青=呼び出し先の終わりを待っている / 赤丸=値の変化(白丸と ? は可能性) / 緑の線=値の元 / 紫の破線=実行条件の元</text>`);
  if (!steps.length) svg.push(`<text x="8" y="${bottom + 12}" fill="#555">この変数を書き換える関数は見つかりませんでした</text>`);
  svg.push('</svg>');

  // ---- Mermaid(gantt で近似) ----
  const gantt = ['gantt', '  dateFormat x', '  axisFormat %L', '  todayMarker off'];
  const ranges = (match: (s: TimingStep) => boolean) => {
    const out: [number, number][] = [];
    steps.forEach((s, i) => {
      if (!match(s)) return;
      const last = out.at(-1);
      if (last && last[1] === i) last[1] = i + 1;
      else out.push([i, i + 1]);
    });
    return out;
  };
  if (segments.length) gantt.push('  section 流れ', ...segments.map((s) => `  ${plainText(s.label)} :${s.from}, ${s.to}`));
  fns.forEach((id, k) => {
    gantt.push(`  section F${k + 1} ${plainText(uniqueName(m, m.functions[id]))}`);
    ranges((s) => s.stack.at(-1) === id).forEach(([a, b]) => gantt.push(`  実行 :${a}, ${b}`));
    ranges((s) => s.stack.at(-1) !== id && s.stack.includes(id)).forEach(([a, b]) => gantt.push(`  呼び出し中 :done, ${a}, ${b}`));
  });
  vars.forEach((id, k) => {
    gantt.push(`  section V${k + 1} ${plainText(placeName(m, id))}`);
    const changes = steps.flatMap((s, i) => s.writes.filter((w) => w.lane === id).map((w) => ({ i, w })));
    for (const { i, w } of changes) gantt.push(`  ${plainText(short(w.value + (w.possible ? '(可能性)' : ''), 24))} :milestone, ${i}, ${i}`);
    if (!changes.length) gantt.push('  変化なし :milestone, 0, 0');
  });
  if (!steps.length) gantt.push('  section -', '  該当なし :0, 1');
  return { ...g.diagram('timing', title, withTitle(title, gantt.join('\n'))), svg: svg.join('') };
}
