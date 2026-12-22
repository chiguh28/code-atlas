import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { decodeSource } from '../../src/core/decode';
import { Project } from '../../src/core/project';
import { initParser } from '../../src/core/parser';
import { fixtures, options } from './helpers';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

describe('文字コード', () => {
  it('Shift_JIS を判定して読む', () => {
    const r = decodeSource(readFileSync(path.join(fixtures, 'c/motor.c')));
    expect(r.encoding).toBe('shift_jis');
    expect(r.text).toContain('モータの出力値');
  });
  it('UTF-8 は BOM を除く', () => {
    expect(decodeSource(new Uint8Array([0xef, 0xbb, 0xbf, 0x61]))).toEqual({ text: 'a', encoding: 'utf-8' });
  });
});

describe('走査と更新', () => {
  it('除外・サイズ上限・差分更新', async () => {
    await initParser();
    const dir = mkdtempSync(path.join(tmpdir(), 'atlas-'));
    try {
      mkdirSync(path.join(dir, 'node_modules'));
      mkdirSync(path.join(dir, 'vendor'));
      writeFileSync(path.join(dir, 'node_modules/x.js'), 'function x(){}');
      writeFileSync(path.join(dir, 'vendor/v.c'), 'void v(void){}');
      writeFileSync(path.join(dir, 'big.c'), '// ' + 'x'.repeat(3000));
      writeFileSync(path.join(dir, 'a.c'), 'void a(void){}');
      const p = new Project([{ name: 'r', path: dir }], { ...options, exclude: ['vendor/**'], maxFileSizeKB: 2 });
      let m = await p.scan();
      expect(m.files).toEqual(['a.c']);
      expect(m.failures).toEqual([{ file: 'big.c', reason: expect.stringContaining('サイズ超過') }]);
      writeFileSync(path.join(dir, 'b.c'), 'void a(void); void b(void){ a(); }');
      m = await p.update([path.join(dir, 'b.c')]);
      expect(m.calls.map((c) => c.calleeId)).toEqual(['a.c#a']);
      rmSync(path.join(dir, 'a.c'));
      m = await p.update([path.join(dir, 'a.c')]);
      expect(m.files).toEqual(['b.c']);
      expect(m.calls[0].certainty).toBe('unresolved');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
