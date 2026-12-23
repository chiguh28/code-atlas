// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import type { ProjectModel } from '../../src/core/model';
import { buildDiagram } from '../../src/core/diagrams';
import { traceTiming } from '../../src/core/diagrams/backtrace';
import { placeName } from '../../src/core/diagrams/common';
import { fnId, fromSources, load, varId } from './helpers';

/** "区間 | 実行中の関数(呼び出し元>自分) | 変数=値 if 条件 <- 原因(値/条件)" */
function rows(m: ProjectModel, name: string, maxDepth = 4): string[] {
  const t = traceTiming(m, varId(m, name), { maxDepth, maxSteps: 80, maxLanes: 20 });
  const seg = (i: number) => t.segments.find((s) => i >= s.from && i < s.to)!.label;
  return t.steps.map((s, i) => [
    seg(i), s.stack.map((f) => m.functions[f].name).join('>'),
    s.writes.map((w) => `${placeName(m, w.lane)}=${w.value}${w.possible ? '?' : ''}${w.cond ? ` if ${w.cond}` : ''}`
      + (w.causes.length ? ` <- ${w.causes.map((c) => `${placeName(m, c.lane)}(${c.reason})`).sort().join(',')}` : '')).join(' & '),
  ].filter(Boolean).join(' | '));
}

describe('変数のタイミング: 書き込みからさかのぼる', () => {
  it('割り込みのフラグ → タスク → 書き込み、の順に並び、無関係な関数は出ない', async () => {
    const m = await fromSources({ 'a.c': `
int raw; int flag; int duty; int other;
void ADC_IRQHandler(void) { raw = ADC_DR; flag = 1; }
static void apply(int v) { duty = v; }
void unrelated(void) { other = 1; }
void main(void) { duty = 0; while (1) { unrelated(); if (flag) { flag = 0; apply(raw); } } }
` });
    expect(rows(m, 'duty')).toEqual([
      'main 初期化 | main | duty=0',
      '割り込み ADC_IRQHandler | ADC_IRQHandler | raw=ADC_DR',
      '割り込み ADC_IRQHandler | ADC_IRQHandler | flag=1',
      'main ループ | main | flag=0 if flag',
      'main ループ | main>apply | duty=v <- flag(条件),raw(値)',
    ]);
  });
  it('ローカル変数・引数・戻り値を通して元の変数へさかのぼる。呼び出しごとの引数を混ぜない', async () => {
    const m = await fromSources({ 'a.c': `
int a, b, out, out2;
int scale(int x) { int y = x * 2; return y; }
void set_a(void) { a = 1; }
void set_b(void) { b = 1; }
void calc(void) { int t = scale(a); out = t; }
void calc2(void) { out2 = scale(b); }
void main(void) { set_a(); set_b(); calc(); calc2(); }
` });
    expect(rows(m, 'out')).toEqual([
      'main | main', 'main | main>set_a | a=1', 'main | main>calc', 'main | main>calc>scale', 'main | main>calc | out=t <- a(値)',
    ]);
  });
  it('途中で抜ける if / continue も実行条件として扱う', async () => {
    const m = await fromSources({ 'a.c': `
int en, x, g;
void f(void) { if (!en) return; g = x; }
void h(void) { for (int i = 0; i < 3; i++) { if (en == 2) continue; g = 5; } }
` });
    expect(rows(m, 'g')).toEqual(['f | f | g=x if not (!en) <- en(条件),x(値)', 'h | h | g=5 if not (en == 2) <- en(条件)']);
  });
  it('ポインタ経由の書き込みと構造体のフィールドを区別し、可能性は ? を付ける', async () => {
    const m = await fromSources({ 'a.c': `
typedef struct { int raw; int flt; } S;
S s; int in1, in2, g, k;
void wr(int *p) { *p = in1; }
void r1(void) { s.flt = in2; }
void r2(void) { s.raw = in1; }
void c(int n) { int *q; if (n) q = &g; else q = &k; *q = s.raw; wr(&g); }
` });
    expect(rows(m, 'g')).toEqual([
      'r2 | r2 | s.raw=in1 <- in1(値)',
      'c | c | g=s.raw? <- s.raw(値)',
      'c | c>wr | g=in1 <- in1(値)',
    ]);
  });
  it('1つの文に複数の代入があっても、原因を取り違えない', async () => {
    const m = await fromSources({ 'a.c': 'int p, q, x, y;\nvoid f(void) { x = p, y = q; }\n' });
    expect(rows(m, 'x')).toEqual(['f | f | x=p <- p(値)']);
  });
  it('++ / memcpy / 循環する依存でも止まらない', async () => {
    const m = await fromSources({ 'a.c': `
int a, b; char src[4], dst[4];
void f(void) { a = b; }
void g(void) { b = a; b++; }
void h(void) { memcpy(dst, src, 4); }
void r(int n) { if (n) r(n - 1); a = n; }
` });
    expect(rows(m, 'a').join('\n')).toContain('a=b <- b(値)');
    expect(rows(m, 'a').join('\n')).toContain('b=b++');
    expect(rows(m, 'dst')).toHaveLength(1);
  });
  it('深さを減らすと、さかのぼる段数が減り、その先を warnings に出す', async () => {
    const m = await fromSources({ 'a.c': `
int a, b, c;
void fa(void) { a = 1; }
void fb(void) { b = a; }
void fc(void) { c = b; }
` });
    expect(rows(m, 'c', 2)).toEqual(['fa | fa | a=1', 'fb | fb | b=a <- a(値)', 'fc | fc | c=b <- b(値)']);
    expect(rows(m, 'c', 1)).toEqual(['fb | fb | b=a', 'fc | fc | c=b <- b(値)']);
    const d = buildDiagram(m, 'timing', { variableId: varId(m, 'c') }, { maxDepth: 1 });
    expect(d.warnings.join('\n')).toMatch(/その先.*a/);
  });
  it('多すぎるときは深さを自動で減らし、対象の変化は必ず残す', async () => {
    const many = Array.from({ length: 100 }, (_, i) => `void w${i}(void) { a = ${i}; }`).join('\n');
    const m = await fromSources({ 'a.c': `int a, g;\n${many}\nvoid z(void) { g = a; }\n` });
    expect(rows(m, 'g')).toEqual(['z | z | g=a']);
    const d = buildDiagram(m, 'timing', { variableId: varId(m, 'g') });
    expect(d.warnings.join('\n')).toMatch(/深さを .*減らし/);
  });
  it('Python: self のフィールド、キーワード引数', async () => {
    const m = await fromSources({ 'a.py': `
class M:
    def __init__(self):
        self.raw = 0
        self.out = 0
    def read(self, v):
        self.raw = v
    def put(self, scale, value):
        self.out = value
    def step(self):
        if self.raw > 3:
            self.put(value=self.raw, scale=other)
` });
    const r = rows(m, 'out');
    expect(r).toContain('M.step | step>put | M.out=value <- M.raw(値)');
    expect(r.some((x) => x.includes('read | M.raw=v'))).toBe(true);
  });
  it('TypeScript: 式だけのアロー関数の戻り値', async () => {
    const m = await fromSources({ 'a.ts': `
let base = 1; let out = 0;
const calc = () => base * 2;
export function setBase(v: number) { base = v; }
export function run() { out = calc(); }
` });
    expect(rows(m, 'out')).toEqual(['setBase | setBase | base=v', 'run | run', 'run | run>calc', 'run | run | out=calc() <- base(値)']);
  });
});

describe('変数のタイミング図', () => {
  let c: ProjectModel;
  beforeAll(async () => { c = await load('c'); });
  it('組み込みの例: g_state に割り込み・タスク・main が関わる', () => {
    const r = rows(c, 'g_state').join('\n');
    for (const f of ['TIM2_IRQHandler', 'USART1_vect', 'comm_task>cmd_dispatch>cmd_reset', 'main>state_step']) expect(r).toContain(f);
    expect(r).not.toContain('motor_set');
    expect(r).toContain('g_state=ST_IDLE? <- g_rx_flag(条件),s_buf(条件)');
  });
  it('SVG: 区間名・対象の印・原因の線、Mermaid は構文エラーなし。ノードから行へ移動できる', async () => {
    const d = buildDiagram(c, 'timing', { variableId: varId(c, 'g_state') });
    const svg = new DOMParser().parseFromString(d.svg!, 'image/svg+xml');
    expect(svg.querySelector('parsererror')).toBeNull();
    expect(svg.documentElement.textContent).toContain('割り込み TIM2_IRQHandler');
    expect(svg.querySelectorAll('.cause').length).toBeGreaterThan(0);
    expect(svg.querySelectorAll('.target').length).toBe(1);
    for (const n of svg.querySelectorAll('g.node')) expect(d.nodes[n.id]).toBeDefined();
    const mermaid = (await import('mermaid')).default;
    await expect(mermaid.parse(d.mermaid)).resolves.toBeTruthy();
  });
  it('関数を対象にしたときは、これまでどおり起点から順にたどる', () => {
    const d = buildDiagram(c, 'timing', { functionId: fnId(c, 'main') });
    expect(d.svg).toContain('sensor_init');
    expect(d.svg).toContain('motor_set');
  });
});
