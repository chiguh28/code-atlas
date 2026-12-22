import { beforeAll, describe, expect, it } from 'vitest';
import type { ProjectModel } from '../../src/core/model';
import { accessesOf, callsFrom, fnId, load, varId } from './helpers';

let m: ProjectModel;
beforeAll(async () => { m = await load('c'); });

describe('C の抽出と名前解決', () => {
  it('解析に失敗したファイルがない', () => {
    expect(m.failures).toEqual([]);
    expect(m.files).toEqual(['command.c', 'device.h', 'main.c', 'motor.c', 'sensor.c']);
  });
  it('static の同名関数は同じファイルのものに解決する', () => {
    const fromMain = m.calls.find((c) => c.callerId === fnId(m, 'main') && c.calleeText === 'reset')!;
    const fromSensor = m.calls.find((c) => c.callerId === fnId(m, 'sensor_init') && c.calleeText === 'reset')!;
    expect(fromMain.calleeId).toBe(fnId(m, 'reset', 'main.c'));
    expect(fromSensor.calleeId).toBe(fnId(m, 'reset', 'sensor.c'));
    expect(fromMain.certainty).toBe('certain');
  });
  it('extern 宣言は定義へ統合する', () => {
    expect(Object.values(m.variables).filter((v) => v.name === 'g_tick')).toHaveLength(1);
    expect(m.variables[varId(m, 'g_tick')]).toMatchObject({ file: 'main.c', scope: 'global', isVolatile: true });
  });
  it('割り込みとタスクを検出する', () => {
    const entry = (n: string) => m.functions[fnId(m, n)].entry?.kind;
    expect(entry('TIM2_IRQHandler')).toBe('isr');
    expect(entry('ISR_USART1_vect')).toBe('isr');
    expect(entry('sensor_task')).toBe('task');
    expect(entry('comm_task')).toBe('task');
    expect(entry('main')).toBe('main');
    expect(entry('reset')).toBeUndefined();
  });
  it('レジスタマクロは register の変数になる', () => {
    expect(m.variables[varId(m, 'TIMER_CNT')]).toMatchObject({ scope: 'register', isVolatile: true });
    expect(accessesOf(m, 'TIMER_CNT')).toEqual(expect.arrayContaining(['sensor_init:write:macro:certain', 'sensor_read:read:macro:certain']));
    expect(accessesOf(m, 'UART_DR')).toContain('ISR_USART1_vect:read:macro:certain');
    expect(accessesOf(m, 'GPIOA')).toContain('sensor_init:write:macro:certain');
  });
  it('関数形式マクロは呼び出しとして扱い、中の変数は警告する', () => {
    expect(callsFrom(m, 'main')).toContain('LED_ON:direct:certain');
    expect(m.warnings.join('\n')).toMatch(/LED_ON.*GPIOA/);
  });
  it('ヘッダに無いレジスタへの書き込みも失わない', () => {
    expect(accessesOf(m, 'PORTB')).toEqual(['motor_set:write:direct:certain']);
  });
  it('外部関数は unresolved として残る', () => {
    expect(callsFrom(m, 'comm_task')).toContain('vTaskDelay:direct:unresolved');
  });
  it('Shift_JIS のソースも位置がずれずに解析できる', () => {
    expect(m.variables[varId(m, 'g_duty')].loc).toMatchObject({ file: 'motor.c', line: 3, col: 8 });
  });
  it('複雑度', () => {
    expect(m.functions[fnId(m, 'reset', 'main.c')].complexity).toBe(1);
    expect(m.functions[fnId(m, 'state_step')].complexity).toBe(6); // 1 + case 3 + if 2
    expect(m.functions[fnId(m, 'cmd_dispatch')].complexity).toBe(5); // 1 + for + if + && + if
  });
  it('直接の読み書き', () => {
    expect(accessesOf(m, 'g_tick')).toEqual(expect.arrayContaining([
      'TIM2_IRQHandler:readwrite:direct:certain', 'reset:write:direct:certain', 'state_step:read:direct:certain', 'sensor_read:read:direct:certain',
    ]));
  });
});

describe('C のポインタ解析', () => {
  it('ローカルポインタ経由の書き込みは指し先の書き込みになる', () => {
    expect(accessesOf(m, 'g_duty')).toEqual(expect.arrayContaining(['motor_set:address:direct:certain', 'motor_set:write:pointer:certain']));
  });
  it('引数渡し(&g_sensor → out → p)をたどる', () => {
    const list = accessesOf(m, 'g_sensor');
    expect(list).toContain('sensor_read:write:pointer:certain');
    const write = m.accesses.find((a) => a.variableId === varId(m, 'g_sensor') && a.kind === 'write' && a.via === 'pointer' && a.field === 'raw' && a.functionId === fnId(m, 'sensor_read'))!;
    // &g_sensor → out → p(&out->raw)→ *p
    expect(write.pointerPath!.map((p) => p.split('#').pop())).toEqual(['g_sensor::raw', 'sensor_read.out', 'sensor_read.p']);
  });
  it('二重ポインタ(*slot = value)', () => {
    expect(m.pointsTo[varId(m, 's_latest')]).toEqual([`${varId(m, 'g_sensor')}::raw`]);
    const read = m.accesses.find((a) => a.variableId === varId(m, 'g_sensor') && a.field === 'raw' && a.kind === 'read' && a.via === 'pointer');
    expect(read?.certainty).toBe('certain');
    expect(accessesOf(m, 's_latest')).toContain('set_value:write:pointer:certain');
  });
  it('関数ポインタ表(指示付き初期化子を含む)は全候補を possible で出す', () => {
    const calls = callsFrom(m, 'cmd_dispatch');
    for (const n of ['cmd_led', 'cmd_motor', 'cmd_reset']) expect(calls).toContain(`${n}:functionPointer:possible`);
  });
  it('行き先が分からない関数ポインタ呼び出しは未解決として残す', () => {
    expect(callsFrom(m, 'cmd_dispatch')).toContain('s_hook:functionPointer:unresolved');
  });
  it('指し先のないポインタへの書き込みは unresolved として残す', () => {
    const u = m.accesses.filter((a) => a.certainty === 'unresolved' && a.functionId === fnId(m, 'motor_set'));
    expect(u.map((a) => a.variableId)).toEqual(['unresolved:*g_unset_ptr']);
    expect(u[0].kind).toBe('write');
    expect(m.warnings.join('\n')).toContain('未解決');
  });
});

describe('ポインタ解析の小さな例', () => {
  const run = async (body: string) => {
    const { fromSources } = await import('./helpers');
    return fromSources({ 'p.c': body });
  };
  it('呼び出し元が分からない引数が混ざると possible', async () => {
    const x = await run('int g;\nvoid api(int *p) { *p = 1; }\nstatic void f(void) { api(&g); }\nvoid ext(int *q) { int *r; r = &g; r = q; *r = 2; }');
    const w = x.accesses.filter((a) => a.via === 'pointer' && a.variableId.endsWith('#g'));
    expect(w.map((a) => `${x.functions[a.functionId!].name}:${a.certainty}`).sort()).toEqual(['api:certain', 'ext:possible']);
  });
  it('二つの指し先は両方 possible', async () => {
    const x = await run('int a, b;\nvoid f(int c) { int *p = c ? &a : &b; *p = 1; }');
    const w = x.accesses.filter((a) => a.via === 'pointer');
    expect(w.map((a) => a.variableId.split('#')[1]).sort()).toEqual(['a', 'b']);
    expect(w.every((a) => a.certainty === 'possible')).toBe(true);
  });
  it('p = *q と 戻り値、構造体コピー', async () => {
    const x = await run(`int v; int *gp; int **gpp;
struct s { int *m; }; struct s s1, s2;
static int *get(void) { return &v; }
void f(void) { int *r; gp = get(); gpp = &gp; r = *gpp; *r = 3; s1.m = r; s2 = s1; *s2.m += 1; }`);
    const acc = x.accesses.filter((a) => a.variableId.endsWith('#v') && a.via === 'pointer').map((a) => `${a.kind}:${a.certainty}`);
    expect(acc).toEqual(['write:certain', 'readwrite:certain']);
  });
  it('構造体はフィールドごとに分ける', async () => {
    const x = await run('int a, b; struct s { int *x; int *y; };\nvoid f(void) { struct s t = { &a, &b }; *t.y = 1; }');
    expect(x.accesses.filter((a) => a.via === 'pointer').map((a) => a.variableId.split('#')[1])).toEqual(['b']);
  });
  it('malloc は行ごとのヒープ、整数アドレスのキャストは固定アドレス', async () => {
    const x = await run('void f(void) { int *h = malloc(4); volatile int *io = (volatile int *)0x40001000; *h = 1; *io = 2; }');
    const names = x.accesses.filter((a) => a.via === 'pointer').map((a) => x.variables[a.variableId].name);
    expect(names).toEqual([expect.stringContaining('ヒープ p.c:1'), '固定アドレス 0x40001000']);
  });
  it('memcpy の宛先は書き込みになる', async () => {
    const x = await run('char dst[4]; char src[4];\nvoid f(void) { char *d = dst; memcpy(d, src, 4); }');
    expect(x.accesses.filter((a) => a.variableId.endsWith('#dst') && a.kind === 'write').map((a) => a.via)).toEqual(['pointer']);
  });
});
