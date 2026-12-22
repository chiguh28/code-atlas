import { describe, expect, it } from 'vitest';
import { preprocessC } from '../../src/core/extract/c-preprocess';
import { fromSources, fnId } from './helpers';

const src = [
  '__interrupt void a(void) { }',
  'volatile __no_init int x @ 0x1000;',
  'int y @ ".section";',
  '__attribute__((section(".a"), aligned(4))) int z;',
  'void b(void) __attribute__((interrupt));',
  '__declspec(dllexport) void __far c(void) { }',
  '#pragma vector=TIMER0_VECTOR',
  '__interrupt void d(void) { }',
  '#pragma interrupt e',
  '__ramfunc void MYKW f(void) { }',
].join('\r\n');

describe('独自拡張の置換', () => {
  const r = preprocessC(src, ['MYKW']);
  it('長さと改行位置が変わらない(行と列がずれない)', () => {
    expect(r.text.length).toBe(src.length);
    const lines = r.text.split('\r\n');
    expect(lines.length).toBe(src.split('\r\n').length);
    src.split('\r\n').forEach((l, i) => expect(lines[i].length).toBe(l.length));
    expect(lines[1].indexOf('x')).toBe(src.split('\r\n')[1].indexOf(' x ') + 1);
  });
  it('独自キーワードと配置指定が消える', () => {
    expect(r.text).not.toMatch(/__interrupt|__no_init|__attribute__|__declspec|__far|__ramfunc|MYKW|@/);
  });
  it('割り込み指定は置換前に記録する', () => {
    expect(r.isrNames.sort()).toEqual(['a', 'b', 'd', 'e']);
  });
  it('解析後の列が元のソースと一致する', async () => {
    const line = '/* 日本語 */ __interrupt void __far handler(void) { }';
    const m = await fromSources({ 'a.c': line });
    const f = m.functions[fnId(m, 'handler')];
    expect(f.loc.line).toBe(0);
    expect(line.slice(f.loc.col).startsWith('void')).toBe(true);
    expect(f.entry?.kind).toBe('isr');
  });
});
