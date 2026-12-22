/** 独立レビューの指摘に対する回帰テスト */
import { describe, expect, it } from 'vitest';
import { buildDiagram } from '../../src/core/diagrams';
import { preprocessC } from '../../src/core/extract/c-preprocess';
import { locate } from '../../src/core/locate';
import type { ProjectModel } from '../../src/core/model';
import { isExcludedAbs } from '../../src/core/scan';
import { ChangeQueue } from '../../src/core/queue';
// @ts-expect-error ビルド用スクリプト(型なし)
import { thirdPartyNotices } from '../../scripts/notices.mjs';
import { flowEdges, sequenceLines, stateEdges } from './edges';
import { callsFrom, fnId, fromSources, varId } from './helpers';

/** "関数:種別:経路:確実度" を、対象の変数名ごとに返す(外部変数・フィールドも名前で引く) */
const acc = (m: ProjectModel, name: string, fn?: string) => m.accesses
  .filter((a) => m.variables[a.variableId]?.name === name && (!fn || m.functions[a.functionId ?? '']?.name === fn))
  .map((a) => `${m.functions[a.functionId ?? '']?.name ?? '-'}:${a.kind}:${a.via}:${a.certainty}`);
const viaPointer = (m: ProjectModel, name: string, fn?: string) => acc(m, name, fn).filter((s) => s.includes(':pointer:'));

describe('1. 括弧の置換はコメント・文字列を無視する', () => {
  it('コメント内の __attribute__( で関数が消えない', async () => {
    const m = await fromSources({ 'a.c': 'int g;\n// TODO: add __attribute__( to the struct\nvoid f(void){ g = 1; }\nvoid main(void){ f(); }' });
    expect(callsFrom(m, 'main')).toEqual(['f:direct:certain']);
    expect(acc(m, 'g')).toEqual(['f:write:direct:certain']);
  });
  it('文字列・文字定数内のキーワードは置換しない', () => {
    const src = 'const char *s = "__declspec(";\nchar c = \'(\';\nconst char *k = "__interrupt @ 0x10";\n';
    expect(preprocessC(src).text).toBe(src);
  });
  it('閉じ括弧が無いときは空白化せず警告する', async () => {
    const r = preprocessC('int __attribute__((packed x;\nvoid f(void){}\n');
    expect(r.text).toContain('void f(void){}');
    expect(r.warnings).toEqual([expect.stringContaining('1行目')]);
    const m = await fromSources({ 'a.c': 'int __attribute__((packed x;\nvoid f(void){}\n' });
    expect(m.warnings.join()).toContain('a.c');
  });
});

describe('14. コメント内の割り込み指定を拾わない', () => {
  it('__interrupt / __attribute__((interrupt)) がコメントにあるだけ', async () => {
    const m = await fromSources({ 'a.c': 'int g;\n/* must run with __interrupt disabled */\nvoid init(void){ g = 1; }\n// see __attribute__((interrupt)) docs\nvoid other(void){ g = 2; }\n/* #pragma interrupt other */\n' });
    expect(Object.values(m.functions).filter((f) => f.entry)).toEqual([]);
  });
});

describe('2. 構造体コピーはフィールドまで流す', () => {
  const src = (body: string) => `typedef struct { int *p; } S; int x, y; S a; S b = { &y };
S mk(void){ S s; s.p = &x; return s; }
void take(S s){ *s.p = 3; }
${body}`;
  it('戻り値', async () => {
    const m = await fromSources({ 'a.c': src('void f(void){ a = mk(); *a.p = 1; a = b; *a.p = 2; }') });
    expect(viaPointer(m, 'x', 'f')).toEqual(['f:write:pointer:possible', 'f:write:pointer:possible']);
    expect(viaPointer(m, 'y', 'f')).toEqual(['f:write:pointer:possible', 'f:write:pointer:possible']);
  });
  it('引数に戻り値を渡す', async () => {
    const m = await fromSources({ 'a.c': src('void f(void){ take(mk()); }') });
    expect(viaPointer(m, 'x', 'take')).toEqual(['take:write:pointer:certain']);
  });
  it('指示子付き複合リテラルの戻り値', async () => {
    const m = await fromSources({ 'a.c': 'typedef struct { int *p; } S; int x; S a; S mk(void){ return (S){ .p = &x }; }\nvoid f(void){ a = mk(); *a.p = 1; }' });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:certain']);
  });
  it('外部関数の戻り値で上書きされた構造体は certain にしない', async () => {
    const m = await fromSources({ 'a.c': 'typedef struct { int *p; } S; int x; S c;\nvoid f(void){ c.p = &x; c = hal_make(); *c.p = 1; }' });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:possible']);
  });
});

describe('3. 外部関数に渡した先のポインタフィールドは未知流入', () => {
  const head = 'typedef struct { int *p; } C; typedef struct { C *inner; } D; int x, z; C c, d; D o;\n';
  it('構造体のアドレス', async () => {
    const m = await fromSources({ 'a.c': `${head}void f(void){ c.p = &x; hal_get(&c); *c.p = 1; }` });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:possible']);
  });
  it('ポインタ経由・入れ子', async () => {
    const m = await fromSources({ 'a.c': `${head}void f(void){ c.p = &x; o.inner = &c; hal_get(&o); *c.p = 1; }` });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:possible']);
  });
  it('memcpy の上書き。コピー元と無関係な構造体は変えない', async () => {
    const m = await fromSources({ 'a.c': `${head}void f(void){ c.p = &x; d.p = &z; memcpy(&c, &d, sizeof c); *c.p = 1; *d.p = 2; }` });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:possible']);
    expect(viaPointer(m, 'z')).toContain('f:write:pointer:certain');
  });
  it('0 埋めの memset と読むだけの関数は certain のまま', async () => {
    const m = await fromSources({ 'a.c': `${head}void f(void){ memset(&c, 0, sizeof c); c.p = &x; printf("%p", &c); memcmp(&c, &d, 4); *c.p = 1; }` });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:certain']);
  });
});

describe('4. 表や構造体ごと外部へ渡した関数', () => {
  it.each([
    ['構造体', 'typedef struct { void (*cb)(int*); } Ops; static void h(int *q){ *q = 1; }\nstatic Ops ops = { h };\nvoid f(void){ h(&x); hal_register(&ops); }'],
    ['関数表', 'typedef void (*cb_t)(int*); static void h(int *q){ *q = 1; }\nstatic cb_t tab[] = { h };\nvoid f(void){ h(&x); hal_register(tab); }'],
    ['値渡し', 'typedef struct { void (*cb)(int*); } Ops; static void h(int *q){ *q = 1; }\nstatic Ops ops = { h };\nvoid f(void){ h(&x); hal_register(ops); }'],
  ])('%s: 引数は未知流入', async (_n, body) => {
    const m = await fromSources({ 'a.c': `int x;\n${body}` });
    expect(viaPointer(m, 'x', 'h')).toEqual(['h:write:pointer:possible']);
  });
});

describe('5. 出所が分からない値', () => {
  it('代入の無い volatile グローバルを番地にする', async () => {
    const m = await fromSources({ 'a.c': 'int x; volatile unsigned HWREG;\nvoid f(void){ int *p = &x; p = (int*)HWREG; *p = 1; }' });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:possible']);
  });
  it('代入のあるグローバルと、未初期化のローカルは certain のまま', async () => {
    const m = await fromSources({ 'a.c': 'int x; int *g;\nvoid f(void){ int *q; int *p = &x; p = q; g = &x; p = g; *p = 1; }' });
    expect(viaPointer(m, 'x')).toEqual(['f:write:pointer:certain']);
  });
});

describe('6. Python の match はフォールスルーしない', () => {
  it('辺の全体', async () => {
    const m = await fromSources({ 'a.py': 'def f(x):\n    match x:\n        case 1:\n            a()\n        case 2:\n            b()\n        case _:\n            c()\n' });
    expect(flowEdges(buildDiagram(m, 'activity', { functionId: fnId(m, 'f') }).mermaid)).toEqual([
      'a() -> 終了', 'b() -> 終了', 'c() -> 終了', 'switch x -[1]-> a()', 'switch x -[2]-> b()', 'switch x -[_]-> c()', '開始 -> switch x',
    ].sort());
  });
});

describe('7・12. finally / catch / continue の流れ', () => {
  const flow = async (src: string, name: string, file = 'a.js') => {
    const m = await fromSources({ [file]: src });
    return flowEdges(buildDiagram(m, 'activity', { functionId: fnId(m, name) }).mermaid);
  };
  it('return は finally を通る', async () => {
    expect(await flow('function f(){ try { return work(); } finally { cleanup(); } }', 'f')).toEqual([
      '開始 -> return work()', 'return work() -> cleanup();', 'cleanup(); -> 終了',
    ].sort());
  });
  it('正常終了と return で finally を分ける', async () => {
    expect(await flow('function f(a){ try { if (a) return 1; work(); } finally { cleanup(); } after(); }', 'f')).toEqual([
      '開始 -> a', 'a -[Yes]-> return 1', 'a -[No]-> work();', 'work(); -> cleanup();', 'cleanup(); -> after();', 'after(); -> 終了',
      'return 1 -> cleanup();~2', 'cleanup();~2 -> 終了',
    ].sort());
  });
  it('try 内の throw は catch へ', async () => {
    expect(await flow('function g(){ try { throw new Error(); } catch (e) { handle(); } done(); }', 'g')).toEqual([
      '開始 -> throw new Error()', 'throw new Error() -[catch e]-> handle();', 'handle(); -> done();', 'done(); -> 終了',
    ].sort());
  });
  it('for の continue は更新式を通る(JS)', async () => {
    expect(await flow('function h(n){ for (let i=0;i<n;i++){ if (i) continue; body(); } }', 'h')).toEqual([
      '開始 -> let i=0;', 'let i=0; -> i<n', 'i<n -[Yes]-> i', 'i -[Yes]-> continue', 'i -[No]-> body();',
      'continue -> i++', 'body(); -> i++', 'i++ -> i<n', 'i<n -[No]-> 終了',
    ].sort());
  });
  it('for の continue は更新式を通る(C)', async () => {
    const e = await flow('void h(int n){ int i; for (i=0;i<n;i++){ if (i) continue; body(); } }', 'h', 'a.c');
    expect(e).toContain('continue -> i++');
    expect(e).not.toContain('continue -> i<n');
  });
});

describe('8. default export の解決', () => {
  const main = "import a from './u';\nimport b from './u2';\nimport c from './u3';\nimport * as u from './u2';\nfunction f(){ a(); b(); c(); u.default(); }";
  it.each(['js', 'ts'])('%s', async (ext) => {
    const m = await fromSources({
      [`u.${ext}`]: 'export default function helper(){}',
      [`u2.${ext}`]: 'function real(){}\nexport default real;',
      [`u3.${ext}`]: 'function other(){}\nexport { other as default };',
      [`m.${ext}`]: main,
    });
    expect(callsFrom(m, 'f').map((c) => c.split(':')[0])).toEqual(['helper', 'real', 'other', 'real']);
  });
});

describe('9. シーケンス図の早期 return とフォールスルー', () => {
  const seq = async (body: string) => {
    const m = await fromSources({ 'a.c': `void log_err(void); void work(void); void a(void); void b(void);\n${body}` });
    return sequenceLines(buildDiagram(m, 'sequence', { functionId: fnId(m, 'f') }).mermaid);
  };
  it('早期 return の後続は「それ以外」に入る', async () => {
    expect(await seq('void f(int e){ if (e) { log_err(); return; } work(); }')).toEqual([
      'alt e', 'f-->>外部/未解決: log_err() ［未解決］', 'Note over f: return(ここで終了)', 'else それ以外', 'f-->>外部/未解決: work() ［未解決］', 'end',
    ]);
  });
  it('呼び出しの無い早期 return', async () => {
    expect(await seq('void f(int e){ if (e) return; work(); }')).toEqual([
      'alt e', 'Note over f: return(ここで終了)', 'else それ以外', 'f-->>外部/未解決: work() ［未解決］', 'end',
    ]);
  });
  it('case のフォールスルーは続きも同じ枠に出る', async () => {
    expect(await seq('void f(int e){ switch(e){ case 0: a(); case 1: b(); break; default: break; } }')).toEqual([
      'alt e == 0', 'f-->>外部/未解決: a() ［未解決］', 'f-->>外部/未解決: b() ［未解決］', 'else e == 1', 'f-->>外部/未解決: b() ［未解決］', 'end',
    ]);
  });
});

describe('10・11. 状態遷移の条件と対象の照合', () => {
  const head = 'typedef enum { IDLE, RUN, STOP, ERR } st_t; st_t state = IDLE; struct M { st_t state; } motor;\n';
  const edges = async (body: string) => {
    const m = await fromSources({ 's.c': head + body });
    return stateEdges(buildDiagram(m, 'state', { variableId: varId(m, 'state') }).mermaid);
  };
  it('OR 条件は両方の状態から', async () => {
    expect(await edges('void f(void){ if (state == RUN || state == STOP) { state = IDLE; } }')).toEqual([
      '[*] -> IDLE : 初期値', 'RUN -> IDLE : f', 'STOP -> IDLE : f',
    ].sort());
  });
  it('AND 条件の残りはガードになる', async () => {
    expect(await edges('void f(int go){ if ((state == RUN || state == STOP) && go) state = IDLE; }')).toEqual([
      '[*] -> IDLE : 初期値', 'RUN -> IDLE : f ［go］', 'STOP -> IDLE : f ［go］',
    ].sort());
  });
  it('別の変数との OR は遷移元を決めない', async () => {
    expect(await edges('void f(int go){ if (state == RUN || go) state = IDLE; }')).toEqual([
      '(任意) -> IDLE : f ［state == RUN ｜｜ go］', '[*] -> IDLE : 初期値',
    ].sort());
  });
  it('motor.state は混ざらない', async () => {
    expect(await edges('void h(void){ motor.state = STOP; state = ERR; }\nvoid i(void){ if (motor.state == RUN) state = RUN; }')).toEqual([
      '(任意) -> ERR : h', '(任意) -> RUN : i ［motor.state == RUN］', '[*] -> IDLE : 初期値',
    ].sort());
  });
});

describe('13. ISR・タスクを登録するだけでは文脈は伝わらない', () => {
  it.each([
    ['ISR', 'void TIM_IRQHandler(void){ helper(); }\nvoid main(void){ NVIC_SetVector(1, TIM_IRQHandler); }'],
    ['タスク生成(定義がある)', 'void xTaskCreate(void (*fn)(void)){ fn(); }\nvoid worker(void){ helper(); }\nvoid main(void){ xTaskCreate(worker); }'],
  ])('%s', async (_n, body) => {
    const m = await fromSources({ 'a.c': `int only; void helper(void){ only++; }\n${body}` });
    expect(buildDiagram(m, 'access', { variableId: varId(m, 'only') }).mermaid).not.toContain('共有');
  });
});

describe('15. 派生クラスのフィールドは基底と同じ変数', () => {
  it.each([
    ['b.py', 'class A:\n    def __init__(self):\n        self.n = 0\nclass B(A):\n    def inc(self):\n        self.n += 1\nclass C(B):\n    def reset(self):\n        self.n = 0\n'],
    ['b.ts', 'class A { n = 0; }\nclass B extends A { inc(){ this.n++; } }\nclass C extends B { reset(){ this.n = 0; } }'],
    ['b.js', 'class A { constructor(){ this.n = 0; } }\nclass B extends A { inc(){ this.n++; } }\nclass C extends B { reset(){ this.n = 0; } }'],
  ])('%s', async (file, src) => {
    const m = await fromSources({ [file]: src });
    const fields = Object.values(m.variables).filter((v) => v.name === 'n');
    expect(fields.map((v) => v.id)).toEqual([`${file}#A.n`]);
    expect(acc(m, 'n', 'inc')).toEqual(['inc:readwrite:direct:certain']);
    expect(acc(m, 'n', 'reset')).toEqual(['reset:write:direct:certain']);
  });
});

describe('16. 除外はルートからの相対で判定する', () => {
  it('親フォルダの build は対象、ルート内の build は除外', () => {
    expect(isExcludedAbs(['/home/build/proj'], '/home/build/proj/src/a.c')).toBe(false);
    expect(isExcludedAbs(['/home/build/proj'], '/home/build/proj/build/a.c')).toBe(true);
    expect(isExcludedAbs(['/w/a', '/w/out'], '/w/out/a.c')).toBe(false);
  });
});

describe('17. 解析中に来た変更は終了後に続けて処理する', () => {
  it('準備前と反映中の変更を取りこぼさない', async () => {
    const applied: string[][] = [];
    let ready = false, release = () => {};
    const q = new ChangeQueue(async (paths) => { applied.push(paths); if (applied.length === 1) await new Promise<void>((r) => { release = r; }); }, () => ready);
    q.add('a');
    await q.drain();
    expect(applied).toEqual([]);
    ready = true;
    const first = q.drain();
    q.add('b');
    await q.drain();
    release();
    await first;
    expect(applied).toEqual([['a'], ['b']]);
  });
});

describe('18. フィールド上ではグローバルの図にしない', () => {
  const src = 'int count; typedef struct { int count; } S; S s; S *ps;\nvoid f(void){ s.count = 1; }\nvoid g(void){ count = 2; s.count = count; ps->count = 3; }\ntypedef struct {\n  int count;\n} T;';
  it('C は理由を返す', async () => {
    const m = await fromSources({ 'a.c': src });
    const field = { reason: expect.stringContaining('フィールド') };
    expect(locate(m, 'a.c', 1, 'count')).toEqual(field);
    expect(locate(m, 'a.c', 2, 'count', true)).toEqual(field);
    expect(locate(m, 'a.c', 2, 'count', false)).toEqual({ variableId: varId(m, 'count') });
    expect(locate(m, 'a.c', 4, 'count')).toEqual(field);
  });
  it('Python / TS のフィールドはそのフィールドの変数', async () => {
    const m = await fromSources({ 'a.ts': 'let n = 0;\nclass A { n = 0; inc(){ this.n++; n++; } }' });
    expect(locate(m, 'a.ts', 1, 'n', true)).toEqual({ variableId: 'a.ts#A.n' });
    expect(locate(m, 'a.ts', 1, 'n', false)).toEqual({ variableId: 'a.ts#n' });
  });
});

describe('20. 同梱ライブラリのライセンス表記', () => {
  it('node_modules の LICENSE を集める', () => {
    const text: string = thirdPartyNotices(['mermaid', 'web-tree-sitter', 'tree-sitter-c']);
    for (const n of ['mermaid', 'web-tree-sitter', 'tree-sitter-c']) expect(text).toContain(`## ${n} `);
    expect(text).toContain('Permission is hereby granted');
    // mermaid が内部に取り込んでいるライブラリの表記
    expect(text).toContain('d3-sankey');
  });
});
