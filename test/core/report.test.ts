// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import mermaid from 'mermaid';
import { buildReport, toCsv } from '../../src/core/report';
import { locate } from '../../src/core/locate';
import { fnId, load, varId } from './helpers';

describe('CSV', () => {
  it('BOM・CRLF・数式の無効化・引用符', () => {
    expect(toCsv([['a', 'b'], ['=1+1', 'x,"y"\nz'], ['@s', -1], ['+x', '-y']])).toBe('﻿a,b\r\n\'=1+1,"x,""y""\nz"\r\n\'@s,-1\r\n\'+x,\'-y\r\n');
  });
});

describe('設計資料', () => {
  it('一覧と図と design.md を作る', async () => {
    const m = await load('c');
    const r = buildReport(m);
    const names = r.files.map((f) => f.path);
    for (const n of ['README.md', 'functions.csv', 'functions.md', 'globals.csv', 'globals.md', 'design.md']) expect(names).toContain(n);
    const get = (n: string) => r.files.find((f) => f.path === n)!.content;
    expect(get('functions.csv')).toContain('state_step,main.c,');
    expect(get('globals.csv')).toMatch(/g_tick,[^\r]*volatile[^\r]*TIM2_IRQHandler/);
    expect(r.diagrams.length).toBeGreaterThan(5);
    for (const d of r.diagrams) {
      expect(names).toContain(`diagrams/${d.name}.mmd`);
      expect(get('design.md')).toContain(`diagrams/${d.name}.svg`);
      await mermaid.parse(d.diagram.mermaid);
    }
    expect(new Set(r.diagrams.map((d) => d.name.toLowerCase())).size).toBe(r.diagrams.length);
  });
});

describe('カーソル位置の対象', () => {
  it('関数名・変数名・呼び出し・ローカル', async () => {
    const m = await load('c');
    const at = (file: string, line: number, word: string) => locate(m, file, line, word);
    const l = (name: string) => m.functions[fnId(m, name)].loc.line;
    expect(at('main.c', l('state_step'), 'state_step').functionId).toBe(fnId(m, 'state_step'));
    expect(at('main.c', l('state_step') + 2, 'g_state').variableId).toBe(varId(m, 'g_state'));
    expect(at('sensor.c', l('sensor_init') + 2, 'reset').functionId).toBe(fnId(m, 'reset', 'sensor.c'));
    expect(at('motor.c', 8, 'p').variableId).toBe('motor.c#motor_set.p');
    expect(at('main.c', 0, 'include')).toEqual({ reason: expect.stringContaining('include') });
  });
});
