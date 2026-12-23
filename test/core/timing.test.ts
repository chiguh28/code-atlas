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
    expect(rows(m, 'g')).toEqual(['f | f | g=x if en <- en(条件),x(値)', 'h | h | g=5 if not (en == 2) <- en(条件)']);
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

describe('変数のタイミング: 実行条件', () => {
  const last = async (body: string, decl = '') => rows(await fromSources({ 'a.c': `int g, a, b, m, err, rdy, rx;\n${decl}\nvoid f(void) { ${body} }\n` }), 'g');
  it.each([
    ['switch から return', 'switch (m) { case 1: return; default: break; } g = 1;', ['f | f | g=1 if not (m == 1) <- m(条件)']],
    ['else if で return', 'if (a) return; else if (b) return; g = 3;', ['f | f | g=3 if not (not (a) && b) <- a(条件),b(条件)']],
    ['入れ子の return', 'if (a) { if (b) return; } g = 3;', ['f | f | g=3 if not (a && b) <- a(条件),b(条件)']],
    ['goto は、飛び先のラベルまで', 'if (err) goto out; g = 1; out: g = 2;', ['f | f | g=1 if not (err) <- err(条件)', 'f | f | g=2']],
    ['無限ループを抜ける条件', 'while (1) { if (a) break; } g = 1;', ['f | f | g=1 if a <- a(条件)']],
    ['回数のループは後ろの条件にしない', 'for (int i = 0; i < a; i++) { b = i; } g = 1;', ['f | f | g=1']],
    ['フォールスルーは1回だけ', 'switch (m) { case 1: a = 1; case 2: g = 5; break; }', ['f | f | g=5 if m == 1 / 2 <- m(条件)']],
    ['短絡と三項演算子', 'a && (g = 1); b ? (g = 2) : (g = 3);', ['f | f | g=1 if a <- a(条件)', 'f | f | g=2 if b <- b(条件)', 'f | f | g=3 if not (b) <- b(条件)']],
    ['三項演算子の条件は値と区別', 'g = m ? a : b;', ['f | f | g=m ? a : b <- a(値),b(値),m(条件)']],
  ])('%s', async (_n, body, want) => { expect(await last(body)).toEqual(want); });
  it('待ちループの条件(割り込みのフラグ待ち)', async () => {
    const m = await fromSources({ 'a.c': `
int rx, rdy, g;
void RX_IRQHandler(void) { rx = DR; rdy = 1; }
void main(void) { while (1) { while (!rdy) {} g = rx; } }
` });
    expect(rows(m, 'g')).toEqual([
      '割り込み RX_IRQHandler | RX_IRQHandler | rx=DR', '割り込み RX_IRQHandler | RX_IRQHandler | rdy=1',
      'main | main | g=rx if rdy <- rdy(条件),rx(値)',
    ]);
  });
  it('同じ関数を2か所から呼んでも、引数・条件・出力先を混ぜない', async () => {
    const m = await fromSources({ 'a.c': `
int g, a, b, en, k, x, y;
void set(int v) { g = v; }
void main(void) { set(a); set(b); if (en) set(3); set(4); }
void cp(int *d, int s) { *d = s; }
void u(void) { cp(&x, a); cp(&k, b); }
void mid(int *o) { *o = a; }
void w(void) { int t; mid(&t); y = t; }
` });
    expect(rows(m, 'g')).toEqual(['main | main', 'main | main>set | g=v <- a(値)', 'main | main>set | g=v <- b(値)', 'main | main>set | g=v <- en(条件)', 'main | main>set | g=v']);
    expect(rows(m, 'k')).toEqual(['u | u', 'u | u>cp', 'u | u>cp | k=s? <- b(値)']);
    expect(rows(m, 'y')).toEqual(['w | w', 'w | w>mid', 'w | w | y=t <- a(値)']);
  });
  it('対象が引数のときは、渡された実引数をさかのぼる', async () => {
    const m = await fromSources({ 'a.c': 'int in;\nvoid h(int v) { int t = v; }\nvoid f(void) { h(in); }\n' });
    expect(rows(m, 'v')).toEqual(['f | f', 'f | f>h | h.v=引数 <- in(値)']);
  });
  it('条件だけで使う関数と、関数ポインタを選ぶ条件も出す', async () => {
    const m = await fromSources({ 'a.c': `
int g, s, sel;
int ok(void) { return s > 1; }
void h1(void) { g = 1; }
void h2(void) { g = 2; }
void f(void) { if (ok()) g = 9; }
void d(void) { void (*fp)(void) = sel ? h1 : h2; fp(); }
` });
    const r = rows(m, 'g');
    expect(r).toContain('f | f>ok');
    expect(r).toContain('f | f | g=9 if ok() <- s(条件)');
    expect(r).toContain('d | d>h1 | g=1? <- sel(条件)');
  });
  it('JS: コールバックの中の代入・条件・要素の元', async () => {
    const m = await fromSources({ 'a.js': `
let g = 0, src = 0, list = [];
export function f() { list.forEach(function (x) { if (!src) return; g = x; }); }
` });
    expect(rows(m, 'g')).toEqual(['f | f | g=x if src <- list(値),src(条件)']);
    const seq = buildDiagram(await fromSources({ 'a.js': 'function k() {}\nfunction f(l) { l.forEach(() => { k(); }); }\n' }), 'sequence', { functionId: 'a.js#f' });
    expect(seq.mermaid).toContain('k()');
  });
  it('Python: with、for-else、and の短絡', async () => {
    const m = await fromSources({ 'a.py': `
path = "x"
b = 0
g = 0
def put():
    global g
    g = 1
def f():
    global g
    with open(path) as fh:
        g = fh.read()
    for i in range(3):
        pass
    else:
        g = 7
    b and put()
` });
    expect(rows(m, 'g')).toEqual(['f | f | g=fh.read() <- path(値)', 'f | f | g=7', 'f | f>put | g=1 <- b(条件)']);
  });
});

describe('変数のタイミング: 規模', () => {
  const time = async (src: string, name: string) => {
    const m = await fromSources({ 'a.c': src }), t = performance.now();
    const d = buildDiagram(m, 'timing', { variableId: varId(m, name) });
    return { d, ms: performance.now() - t };
  };
  it('多数の呼び出し元・深い連鎖・相互参照でも 2 秒以内に終わり、省略を知らせる', async () => {
    const n = 1500, range = (k: number, f: (i: number) => string) => Array.from({ length: k }, (_, i) => f(i)).join('\n');
    const wide = await time(`int g, c;\nvoid w(void) { g = c; }\n${range(n, (i) => `void r${i}(void) { c = ${i}; w(); }`)}\n`, 'g');
    const deep = await time(`int g, a;\nvoid f0(int v) { g = v; }\n${range(n, (i) => `void f${i + 1}(int v) { f${i}(v); }`)}\nvoid main(void) { f${n}(a); }\n`, 'g');
    const mesh = await time(`int v0;\n${range(300, (i) => `int v${i + 1};`)}\n${range(300, (i) => `void f${i}(void) { v${i} = v${(i * 7 + 1) % 300} + v${(i * 13 + 5) % 300}; }`)}\n`, 'v0');
    for (const r of [wide, deep, mesh]) expect(r.ms).toBeLessThan(2000);
    expect(wide.d.truncated).toBeDefined();
    expect(deep.d.truncated ?? deep.d.warnings.join()).toBeTruthy();
    expect(mesh.d.warnings.join()).toMatch(/減らし/);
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
