// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import mermaid from 'mermaid';
import type { ProjectModel } from '../../src/core/model';
import { buildDiagram, DIAGRAMS, escapeLabel } from '../../src/core/diagrams';
import { fnId, fromSources, load, varId } from './helpers';

let c: ProjectModel, py: ProjectModel, js: ProjectModel, ts: ProjectModel;
beforeAll(async () => {
  [c, py, js, ts] = [await load('c'), await load('python'), await load('js'), await load('ts')];
  mermaid.initialize({ startOnLoad: false, securityLevel: 'strict', maxTextSize: 900000 });
});

async function parses(text: string): Promise<void> {
  try { await mermaid.parse(text); } catch (e) { throw new Error(`${(e as Error).message}\n---\n${text}`); }
}

describe('全図の Mermaid が実物のパーサを通る', () => {
  it('パーサは壊れた図を拒否する(検査が効いていることの確認)', async () => {
    await expect(mermaid.parse('flowchart LR\n  a["x" --> ')).rejects.toThrow();
    await expect(mermaid.parse('sequenceDiagram\n  loop x\n')).rejects.toThrow();
  });
  it('20 種類の図がある', () => expect(DIAGRAMS).toHaveLength(20));
  it('C / Python / JS / TS の全関数・全変数・全スコープ', async () => {
    let count = 0;
    for (const m of [c, py, js, ts]) {
      for (const d of DIAGRAMS) {
        const targets: object[] = [];
        if (d.needs === 'scope') targets.push({});
        if (d.needs === 'function' || d.needs === 'any') Object.keys(m.functions).forEach((functionId) => targets.push({ functionId }));
        if (d.needs === 'variable' || d.needs === 'any') Object.keys(m.variables).forEach((variableId) => targets.push({ variableId }));
        for (const t of targets) {
          const g = buildDiagram(m, d.kind, t);
          await parses(g.mermaid);
          expect(g.title.length).toBeGreaterThan(0);
          count++;
        }
      }
    }
    expect(count).toBeGreaterThan(300);
  }, 120000);
  it('記号を含むラベルでも壊れない', async () => {
    const m = await fromSources({
      'a.py': 'x = 0\ndef f(a):\n    global x\n    if a == "}]) --> ; # <b> `q` |":\n        x = "end;:#{}()[]"\n    while a < 1 and x != \'%%\':\n        g("\\"")\n    for i in [1]:\n        pass\n',
      'b.js': 'class A { m(o) { switch (o) { case "a:b;{": this.s = "<<x>>"; break; default: this.s = "```"; } } }\nfunction end(){ new A().m("-->") }',
    });
    for (const d of DIAGRAMS) {
      for (const t of d.needs === 'scope' ? [{}] : [...Object.keys(m.functions).map((functionId) => ({ functionId })), ...Object.keys(m.variables).map((variableId) => ({ variableId }))]) {
        if (d.needs === 'function' && !('functionId' in t)) continue;
        if (d.needs === 'variable' && !('variableId' in t)) continue;
        await parses(buildDiagram(m, d.kind, t).mermaid);
      }
    }
  });
});

describe('図の内容', () => {
  it('ラベルのエスケープ', () => {
    expect(escapeLabel('a"b<c>#`')).toBe('a#quot;b#lt;c#gt;#35;#96;');
  });
  it('呼び出しグラフ: ノード id は連番、可能性は破線、未解決は明示', () => {
    const g = buildDiagram(c, 'callees', { functionId: fnId(c, 'cmd_dispatch') });
    expect(g.mermaid).toMatch(/n0\b/);
    expect(g.mermaid).not.toContain('command.c#');
    expect(g.mermaid).toMatch(/-\.->\|"[^"]*可能性/);
    expect(g.mermaid).toContain('未解決');
    expect(g.mermaid).toContain('静的解析による推定');
    expect(Object.values(g.nodes).some((l) => l.file === 'command.c')).toBe(true);
  });
  it('呼ぶ側', () => {
    const g = buildDiagram(c, 'callers', { functionId: fnId(c, 'motor_set') });
    expect(g.mermaid).toContain('state_step');
    expect(g.mermaid).toContain('cmd_motor');
    expect(g.mermaid).toContain('main');
  });
  it('上限を超えると N/M を出す', () => {
    const g = buildDiagram(c, 'callees', { functionId: fnId(c, 'main') }, { maxNodes: 3 });
    expect(g.truncated!.shown).toBe(3);
    expect(g.truncated!.total).toBeGreaterThan(3);
    expect(g.mermaid).toContain(`3/${g.truncated!.total} 件を表示`);
  });
  it('深さの上限', () => {
    const g = buildDiagram(c, 'callees', { functionId: fnId(c, 'main') }, { maxDepth: 1 });
    expect(g.mermaid).not.toContain('cmd_dispatch');
    expect(g.truncated).toBeDefined();
  });
  it('読み書き図: 色、共有と volatile なし', () => {
    const g = buildDiagram(c, 'access', { variableId: varId(c, 'g_rx_flag') });
    expect(g.mermaid).toContain('共有(競合の可能性)');
    expect(g.mermaid).toContain('volatile なし');
    expect(g.mermaid).toMatch(/linkStyle [\d,]+ stroke:#d32f2f/);
    expect(g.mermaid).toMatch(/linkStyle [\d,]+ stroke:#1976d2/);
    const tick = buildDiagram(c, 'access', { variableId: varId(c, 'g_tick') });
    expect(tick.mermaid).toContain('共有(競合の可能性)');
    expect(tick.mermaid).not.toContain('volatile なし');
  });
  it('読み書き図: 未解決のポインタ書き込みを黙って省かない', () => {
    const g = buildDiagram(c, 'access', { variableId: varId(c, 'g_duty') });
    expect(g.mermaid).toContain('未解決');
    expect(g.mermaid).toContain('g_unset_ptr');
  });
  it('ポインタ参照図: 引数渡しの経路が辺になる', () => {
    const g = buildDiagram(c, 'pointer', { variableId: varId(c, 'g_sensor') });
    for (const s of ['sensor_read.out', 'sensor_read.p', 's_latest', '引数', 'アドレス取得']) expect(g.mermaid).toContain(s);
  });
  it('シーケンス: order 順、loop と alt、参加者の切替', () => {
    const g = buildDiagram(c, 'sequence', { functionId: fnId(c, 'main') });
    const t = g.mermaid;
    expect(t.indexOf('reset()')).toBeLessThan(t.indexOf('sensor_init()'));
    expect(t).toContain('loop ');
    expect(t).toContain('alt ');
    const byFile = buildDiagram(c, 'sequence', { functionId: fnId(c, 'main') }, { participants: 'file' });
    expect(byFile.mermaid).toContain('sensor.c');
    expect(byFile.mermaid).not.toMatch(/participant n\d+ as state_step/);
  });
  it('同名の static 関数はファイル名で区別し、1行の if の書き込みは1回だけ数える', () => {
    expect(buildDiagram(c, 'sequence', { functionId: fnId(c, 'main') }).mermaid).toContain('reset(sensor.c)');
    const t = buildDiagram(c, 'timing', { functionId: fnId(c, 'state_step') });
    // state_step の g_state への代入は 3 行(うち1行は1行の if)。変化点の丸が 3 個、値はそれぞれ1回
    const svg = new DOMParser().parseFromString(t.svg!, 'image/svg+xml');
    const writes = [...t.mermaid.matchAll(/^ {2}(\S+) :milestone, (\d+), \2$/gm)].map((m) => m[1]);
    expect(writes.filter((v) => v.startsWith('ST＿') || v.startsWith('ST_'))).toEqual(['ST_RUN', 'ST_ERROR', 'ST_IDLE']);
    const lanes = [...svg.querySelectorAll('circle')].length;
    expect(lanes).toBe(writes.length);
  });
  it('フローチャート: 題に複雑度、分岐', () => {
    const g = buildDiagram(c, 'activity', { functionId: fnId(c, 'state_step') });
    expect(g.title).toContain('複雑度 6');
    expect(g.mermaid).toContain('g_state');
    expect(g.mermaid).toContain('ST_ERROR');
  });
  it('状態遷移: switch と代入から', () => {
    const t = buildDiagram(c, 'state', { variableId: varId(c, 'g_state') }).mermaid;
    const label = (n: string) => new RegExp(`state "${n}" as (n\\d+)`).exec(t)![1];
    const edge = (a: string, b: string) => expect(t).toMatch(new RegExp(`${label(a)} --> ${label(b)}\\b`));
    edge('ST_IDLE', 'ST_RUN'); edge('ST_RUN', 'ST_ERROR'); edge('ST_ERROR', 'ST_IDLE');
    expect(t).toContain(`[*] --> ${label('ST_IDLE')}`);
    const p = buildDiagram(py, 'state', { variableId: varId(py, 'state') }).mermaid;
    expect(p).toMatch(/idle/);
    expect(p).toMatch(/run/);
  });
  it('影響範囲: 変数を読む関数とその呼び出し元', () => {
    const g = buildDiagram(c, 'impact', { variableId: varId(c, 'g_duty') });
    expect(g.mermaid).toContain('motor_set');
    expect(g.mermaid).toContain('state_step');
  });
  it('タイミング: 自前 SVG と gantt', async () => {
    const g = buildDiagram(c, 'timing', { functionId: fnId(c, 'main') });
    expect(g.mermaid).toContain('gantt');
    expect(g.svg).toMatch(/^<svg[\s\S]*<\/svg>$/);
    expect(g.svg).toContain('g_tick');
    expect(new DOMParser().parseFromString(g.svg!, 'image/svg+xml').querySelector('parsererror')).toBeNull();
  });
  it('クラス・パッケージ・推定図', () => {
    expect(buildDiagram(ts, 'class', {}).mermaid).toContain('<|--');
    expect(buildDiagram(c, 'class', {}).mermaid).toContain('sensor_t');
    for (const k of ['usecase', 'deployment', 'profile'] as const) expect(buildDiagram(c, k, {}).title).toContain('推定・要編集');
    expect(buildDiagram(c, 'component', {}).mermaid).toContain('sensor.c');
    expect(buildDiagram(js, 'package', {}).mermaid).toContain('flowchart');
  });
});
