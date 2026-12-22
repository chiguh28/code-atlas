/** 実ブラウザで webview の HTML を開き、描画・出力・クリックを確認する(要 npm run build) */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import puppeteer, { type Browser, type Page } from 'puppeteer-core';
import { copyFileSync, existsSync, writeFileSync, mkdirSync } from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { webviewHtml } from '../../src/webview-html';
import { buildDiagram, DIAGRAMS, type DiagramKind, type DiagramTarget } from '../../src/core/diagrams';
import type { Diagram, ProjectModel } from '../../src/core/model';
import { buildReport } from '../../src/core/report';
import { fnId, fromSources, load, varId } from '../core/helpers';

const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', '/usr/bin/google-chrome'].find((p) => existsSync(p));
/** 毎回上書きする作業フォルダ(.gitignore の out/ 配下) */
const work = path.resolve(__dirname, '../../out/browser-test');
let browser: Browser, page: Page;
let c: ProjectModel, ts: ProjectModel;
const problems: string[] = [];

type Msg = { type: string; [k: string]: unknown };
const send = (msg: unknown) => page.evaluate((m) => window.postMessage(m, '*'), msg as never);
const next = async (type: string): Promise<Msg> => {
  await page.waitForFunction((t) => (window as never as { __out: Msg[] }).__out.some((m) => m.type === t), { timeout: 60000 }, type);
  return page.evaluate((t) => {
    const out = (window as never as { __out: Msg[] }).__out;
    return out.splice(out.findIndex((m) => m.type === t), 1)[0];
  }, type);
};
const show = async (diagram: Diagram) => {
  await send({ type: 'show', state: { diagram, depth: 4, direction: 'LR', participants: 'function' } });
  return next('rendered');
};
/** PNG の中で白以外の画素の割合 */
const inked = (data: string) => page.evaluate(async (d) => {
  const bytes = Uint8Array.from(atob(d), (ch) => ch.charCodeAt(0));
  const bmp = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const g = canvas.getContext('2d')!;
  g.drawImage(bmp, 0, 0);
  const px = g.getImageData(0, 0, bmp.width, bmp.height).data;
  let n = 0;
  for (let i = 0; i < px.length; i += 4) if (px[i + 3] > 0 && px[i] + px[i + 1] + px[i + 2] < 720) n++;
  return { ratio: n / (px.length / 4), width: bmp.width, height: bmp.height };
}, data);

const targets = (): [ProjectModel, DiagramKind, DiagramTarget][] => [
  ...DIAGRAMS.map((d): [ProjectModel, DiagramKind, DiagramTarget] => {
    if (d.needs === 'scope') return [d.kind === 'class' ? ts : c, d.kind, {}];
    if (d.kind === 'access' || d.kind === 'pointer') return [c, d.kind, { variableId: varId(c, 'g_sensor') }];
    if (d.kind === 'state') return [c, d.kind, { variableId: varId(c, 'g_state') }];
    return [c, d.kind, { functionId: fnId(c, d.kind === 'callers' ? 'motor_set' : d.kind === 'activity' ? 'state_step' : 'main') }];
  }),
  [c, 'class', {}],
];

beforeAll(async () => {
  [c, ts] = [await load('c'), await load('ts')];
  mkdirSync(work, { recursive: true });
  copyFileSync(path.resolve(__dirname, '../../dist/webview.js'), path.join(work, 'webview.js'));
  writeFileSync(path.join(work, 'index.html'), webviewHtml('webview.js', 'testnonce'));
  browser = await puppeteer.launch({ executablePath: chrome, headless: true, args: ['--allow-file-access-from-files'] });
  page = await browser.newPage();
  await page.setViewport({ width: 1400, height: 900 });
  await page.evaluateOnNewDocument(() => {
    const w = window as never as { __out: unknown[]; acquireVsCodeApi: unknown };
    w.__out = [];
    w.acquireVsCodeApi = () => ({ postMessage: (m: unknown) => w.__out.push(m) });
  });
  page.on('console', (m) => { if (['error', 'warn'].includes(m.type())) problems.push(m.text()); });
  page.on('pageerror', (e) => problems.push(String(e)));
  await page.goto(pathToFileURL(path.join(work, 'index.html')).href);
  await next('ready');
});
afterAll(async () => { await browser?.close(); });

describe('webview(実ブラウザ)', () => {
  it('全種類の図が描け、PNG と SVG が空でなく、クリックで位置が分かる', async () => {
    const failures: string[] = [];
    for (const [m, kind, target] of targets()) {
      const diagram = buildDiagram(m, kind, target);
      const r = await show(diagram);
      if (!r.ok) { failures.push(`${kind}: ${r.error}`); continue; }
      if (await page.$('#canvas foreignObject')) failures.push(`${kind}: foreignObject があります`);
      await page.screenshot({ path: path.join(work, `${kind}.png`) as `${string}.png` });

      await page.click('#savePng');
      const msg = await Promise.race([next('save'), next('message')]);
      if (msg.type !== 'save') { failures.push(`${kind}: PNG ${msg.text}`); continue; }
      const png = await inked(msg.data as string);
      if (!(png.ratio > 0.001 && png.width > 50 && png.height > 30)) failures.push(`${kind}: PNG が空 ${JSON.stringify(png)}`);

      await page.click('#saveSvg');
      const svg = (await next('save')).data as string;
      if (!/^<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/.test(svg) || svg.length < 500 || svg.includes('data-open')) failures.push(`${kind}: SVG が不正`);

      if (Object.keys(diagram.nodes).length) {
        const clickable = await page.$$('#canvas [data-open]');
        if (!clickable.length) { failures.push(`${kind}: クリックできる要素がありません`); continue; }
        const node = await page.evaluate(() => {
          const el = [...document.querySelectorAll('#canvas [data-open]')].find((e) => e.tagName === 'text') ?? document.querySelector('#canvas [data-open]')!;
          el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          return (window as never as { __out: Msg[] }).__out.find((x) => x.type === 'open')?.node as string | undefined;
        });
        if (!node || !diagram.nodes[node]) failures.push(`${kind}: クリックで位置が取れません`);
        else await next('open');
      }
    }
    expect(failures).toEqual([]);
  });

  it('透過 PNG と倍率', async () => {
    await show(buildDiagram(c, 'callees', { functionId: fnId(c, 'main') }));
    const size = async (scale: string) => {
      await page.select('#scale', scale);
      await page.click('#savePng');
      return inked((await next('save')).data as string);
    };
    const one = await size('1'), four = await size('4');
    expect(Math.abs(four.width - one.width * 4)).toBeLessThanOrEqual(4);
  });

  it('記号や日本語のラベルがそのまま表示される', async () => {
    const m = await fromSources({ 'a.py': 'def f(a):\n    if a == "}]<b>#;|":\n        g("日本語")\n' });
    const r = await show(buildDiagram(m, 'activity', { functionId: fnId(m, 'f') }));
    expect(r.ok).toBe(true);
    const text = await page.$eval('#canvas svg', (e) => e.textContent!.replace(/\s+/g, ''));
    expect(text).toContain('a=="}]<b>#;|"');
    expect(text).toContain('g("日本語")');
  });

  it('設計資料の一括画像化', async () => {
    const items = buildReport(c).diagrams.map((d) => ({ name: d.name, mermaid: d.diagram.mermaid, svg: d.diagram.svg }));
    await send({ type: 'batch', items });
    await next('batchDone');
    const out = await page.evaluate(() => (window as never as { __out: Msg[] }).__out.splice(0).filter((m) => m.type === 'batchItem').map((m) => ({ name: m.name, svg: (m.svg as string)?.length ?? 0, png: (m.png as string)?.length ?? 0, error: m.error })));
    expect(out.filter((o) => o.error || o.svg < 500 || o.png < 500)).toEqual([]);
    expect(out).toHaveLength(items.length);
  });

  it('CSP 違反やスクリプトエラーがない', () => {
    expect(problems.filter((p) => /Content Security Policy|Uncaught|TypeError/.test(p))).toEqual([]);
  });
});
