import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { Project } from '../../src/core/project';
import { initParser } from '../../src/core/parser';
import { options } from './helpers';

describe('フォルダ単位の変更', () => {
  it('フォルダの名前変更(削除 + 追加の通知がフォルダだけ)を反映する', async () => {
    await initParser();
    const dir = mkdtempSync(path.join(tmpdir(), 'atlas-dir-'));
    mkdirSync(path.join(dir, 'old'));
    writeFileSync(path.join(dir, 'old/a.c'), 'void a(void){}');
    const p = new Project([{ name: 'r', path: dir }], options);
    expect((await p.scan()).files).toEqual(['old/a.c']);
    renameSync(path.join(dir, 'old'), path.join(dir, 'new'));
    const m = await p.update([path.join(dir, 'old'), path.join(dir, 'new')]);
    expect(m.files).toEqual(['new/a.c']);
  });
});
