import mermaid from 'mermaid';
import type { FromWebview, ToWebview, ViewState } from '../protocol';

declare function acquireVsCodeApi(): { postMessage(m: FromWebview): void };
const vscode = acquireVsCodeApi();
const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const view = $('view'), canvas = $('canvas');

// htmlLabels を切るのは、PNG 化で canvas を汚染しないため(型定義に無い版があるので型を合わせる)
const config = {
  startOnLoad: false, securityLevel: 'strict', theme: 'default', htmlLabels: false, maxTextSize: 900000, maxEdges: 3000,
  flowchart: { htmlLabels: false, useMaxWidth: false }, sequence: { useMaxWidth: false }, state: { useMaxWidth: false },
  class: { htmlLabels: false, useMaxWidth: false }, gantt: { useMaxWidth: false, useWidth: 1200 },
};
mermaid.initialize(config as unknown as Parameters<typeof mermaid.initialize>[0]);

let state: ViewState | undefined;
let zoom = 1, x = 0, y = 0;
let serial = 0;
const apply = () => { canvas.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`; };

async function toSvg(source: { mermaid: string; svg?: string }): Promise<string> {
  if (source.svg) return source.svg;
  const id = `atlas${++serial}`;
  try {
    return (await mermaid.render(id, source.mermaid)).svg;
  } finally {
    document.getElementById(`d${id}`)?.remove();
  }
}

/** 画面上の SVG を、単体で開ける大きさ指定付きの SVG にする */
function standalone(svg: SVGSVGElement, scale: number, background: boolean): { text: string; width: number; height: number } {
  const box = svg.viewBox.baseVal;
  const rect = box && box.width ? box : svg.getBBox();
  const width = Math.ceil(rect.width), height = Math.ceil(rect.height);
  const clone = svg.cloneNode(true) as SVGSVGElement;
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
  clone.setAttribute('width', String(width * scale));
  clone.setAttribute('height', String(height * scale));
  if (!clone.getAttribute('viewBox')) clone.setAttribute('viewBox', `${rect.x} ${rect.y} ${width} ${height}`);
  clone.style.removeProperty('max-width');
  clone.querySelectorAll('[data-open]').forEach((e) => e.removeAttribute('data-open'));
  if (background) {
    const bg = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
    bg.setAttribute('x', String(rect.x));
    bg.setAttribute('y', String(rect.y));
    bg.setAttribute('width', String(width));
    bg.setAttribute('height', String(height));
    bg.setAttribute('fill', '#ffffff');
    clone.insertBefore(bg, clone.firstChild);
  }
  return { text: new XMLSerializer().serializeToString(clone), width: width * scale, height: height * scale };
}

async function toPng(svg: SVGSVGElement, scale: number, transparent: boolean): Promise<string> {
  const box = svg.viewBox.baseVal;
  const w = box?.width || svg.getBBox().width, h = box?.height || svg.getBBox().height;
  // canvas の上限を超える場合は倍率を下げる
  const limit = Math.min(scale, 16000 / Math.max(w, h), Math.sqrt(120e6 / (w * h)));
  if (limit < scale) vscode.postMessage({ type: 'message', text: `図が大きいため、倍率を ${limit.toFixed(2)} に下げて出力します` });
  const s = standalone(svg, limit, false);
  const img = new Image();
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(s.text)}`;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(s.width));
  c.height = Math.max(1, Math.round(s.height));
  const g = c.getContext('2d')!;
  if (!transparent) { g.fillStyle = '#ffffff'; g.fillRect(0, 0, c.width, c.height); }
  g.drawImage(img, 0, 0, c.width, c.height);
  const url = c.toDataURL('image/png');
  if (url.length < 100) throw new Error('画像を作れませんでした(図が大きすぎます)');
  return url.slice(url.indexOf(',') + 1);
}

/** 要素から図のノード id(n0, n1…)を取り出す */
function nodeOf(el: Element): string | undefined {
  const nodes = state?.diagram.nodes ?? {};
  for (let e: Element | null = el; e && e !== canvas; e = e.parentElement) {
    const candidates = [e.getAttribute('name'), e.getAttribute('data-id'), /(?:^|[-_])(n\d+)(?:[-_]\d+)?$/.exec(e.id)?.[1]];
    // シーケンス図の参加者は文字と枠が同じグループにある
    if (e.tagName === 'text' && e.parentElement) candidates.push(e.parentElement.querySelector(':scope > [name]')?.getAttribute('name') ?? null);
    for (const c of candidates) if (c && nodes[c]) return c;
  }
  return undefined;
}

function fit(): void {
  const svg = canvas.querySelector('svg');
  if (!svg) return;
  const box = svg.viewBox.baseVal;
  const w = box?.width || 100, h = box?.height || 100;
  zoom = Math.min(1, (view.clientWidth - 16) / w, (view.clientHeight - 16) / h);
  zoom = Math.max(zoom, 0.1);
  x = 8;
  y = 8;
  apply();
}

async function show(next: ViewState): Promise<void> {
  const sameDiagram = state?.diagram.title === next.diagram.title;
  state = next;
  $<HTMLInputElement>('depth').value = String(next.depth);
  $<HTMLSelectElement>('direction').value = next.direction;
  $<HTMLSelectElement>('participants').value = next.participants;
  const info = $('info');
  info.replaceChildren(...[next.diagram.title, ...next.diagram.warnings.slice(0, 20)].map((t) => Object.assign(document.createElement('p'), { textContent: t })));
  try {
    canvas.innerHTML = await toSvg(next.diagram);
    const svg = canvas.querySelector('svg')!;
    const box = svg.viewBox.baseVal;
    if (box?.width) { svg.setAttribute('width', String(box.width)); svg.setAttribute('height', String(box.height)); svg.style.removeProperty('max-width'); }
    svg.querySelectorAll('g, rect, text').forEach((e) => { if (nodeOf(e)) e.setAttribute('data-open', ''); });
    if (!sameDiagram) fit();
    vscode.postMessage({ type: 'rendered', ok: true });
  } catch (e) {
    const pre = document.createElement('pre');
    pre.textContent = `図を描けませんでした: ${(e as Error).message}\n\nMermaid の保存・コピーは利用できます。`;
    canvas.replaceChildren(pre);
    zoom = 1; x = 8; y = 8; apply();
    vscode.postMessage({ type: 'rendered', ok: false, error: (e as Error).message });
  }
}

async function batch(items: Extract<ToWebview, { type: 'batch' }>['items']): Promise<void> {
  const holder = document.createElement('div');
  holder.style.cssText = 'position:absolute;left:-100000px;top:0';
  document.body.appendChild(holder);
  for (const item of items) {
    try {
      holder.innerHTML = await toSvg(item);
      const svg = holder.querySelector('svg')!;
      const out = standalone(svg, 1, true).text;
      let png: string | undefined, error: string | undefined;
      try { png = await toPng(svg, 2, false); } catch (e) { error = (e as Error).message; }
      vscode.postMessage({ type: 'batchItem', name: item.name, svg: out, png, error });
    } catch (e) {
      vscode.postMessage({ type: 'batchItem', name: item.name, error: (e as Error).message });
    }
  }
  holder.remove();
  vscode.postMessage({ type: 'batchDone' });
}

window.addEventListener('message', (e: MessageEvent<ToWebview>) => {
  if (e.data.type === 'show') void show(e.data.state);
  else if (e.data.type === 'batch') void batch(e.data.items);
});

// ---- ズームと移動 ----
function zoomAt(factor: number, cx = view.clientWidth / 2, cy = view.clientHeight / 2): void {
  const next = Math.min(8, Math.max(0.05, zoom * factor));
  x = cx - ((cx - x) * next) / zoom;
  y = cy - ((cy - y) * next) / zoom;
  zoom = next;
  apply();
}
$('zoomIn').onclick = () => zoomAt(1.25);
$('zoomOut').onclick = () => zoomAt(0.8);
$('zoomFit').onclick = fit;
view.addEventListener('wheel', (e) => {
  e.preventDefault();
  const r = view.getBoundingClientRect();
  zoomAt(e.deltaY < 0 ? 1.1 : 1 / 1.1, e.clientX - r.left, e.clientY - r.top);
}, { passive: false });
let drag: { px: number; py: number; moved: boolean } | undefined;
view.addEventListener('pointerdown', (e) => { if (e.button === 0) drag = { px: e.clientX, py: e.clientY, moved: false }; });
window.addEventListener('pointermove', (e) => {
  if (!drag) return;
  const dx = e.clientX - drag.px, dy = e.clientY - drag.py;
  if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 4) return;
  drag = { px: e.clientX, py: e.clientY, moved: true };
  view.classList.add('drag');
  x += dx;
  y += dy;
  apply();
});
let dragged = false;
window.addEventListener('pointerup', () => { dragged = !!drag?.moved; drag = undefined; view.classList.remove('drag'); });
canvas.addEventListener('click', (e) => {
  const node = !dragged && nodeOf(e.target as Element);
  if (node) vscode.postMessage({ type: 'open', node });
});

// ---- 表示の切り替え ----
for (const id of ['depth', 'direction', 'participants']) {
  $(id).addEventListener('change', () => vscode.postMessage({
    type: 'options',
    depth: Math.min(20, Math.max(1, Number($<HTMLInputElement>('depth').value) || 1)),
    direction: $<HTMLSelectElement>('direction').value as 'LR' | 'TD',
    participants: $<HTMLSelectElement>('participants').value as 'function' | 'file',
  }));
}

// ---- 出力 ----
const current = () => {
  const svg = canvas.querySelector('svg');
  if (!svg) vscode.postMessage({ type: 'message', text: '出力できる図がありません' });
  return svg;
};
const scale = () => Number($<HTMLSelectElement>('scale').value);
const transparent = () => $<HTMLSelectElement>('background').value === 'transparent';
const report = (e: unknown) => vscode.postMessage({ type: 'message', text: `画像の出力に失敗しました: ${(e as Error).message}。SVG 保存を利用してください` });
$('savePng').onclick = () => { const svg = current(); if (svg) toPng(svg, scale(), transparent()).then((data) => vscode.postMessage({ type: 'save', format: 'png', data }), report); };
$('saveSvg').onclick = () => { const svg = current(); if (svg) vscode.postMessage({ type: 'save', format: 'svg', data: standalone(svg, 1, !transparent()).text }); };
$('saveMmd').onclick = () => vscode.postMessage({ type: 'save', format: 'mmd' });
$('saveMd').onclick = () => vscode.postMessage({ type: 'save', format: 'md' });
$('copyMermaid').onclick = () => vscode.postMessage({ type: 'copyMermaid' });
$('copyImage').onclick = async () => {
  const svg = current();
  if (!svg) return;
  try {
    const bytes = Uint8Array.from(atob(await toPng(svg, scale(), transparent())), (c) => c.charCodeAt(0));
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': new Blob([bytes], { type: 'image/png' }) })]);
    vscode.postMessage({ type: 'imageCopied' });
  } catch (e) {
    vscode.postMessage({ type: 'message', text: `この環境では画像をコピーできません(${(e as Error).message})。「PNG 保存」を利用してください` });
  }
};

vscode.postMessage({ type: 'ready' });
