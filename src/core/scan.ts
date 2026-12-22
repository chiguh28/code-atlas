import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { globToRegExp } from './glob';
import { languageOf } from './extract/languages';

export const DEFAULT_EXCLUDES = ['node_modules', '.git', 'dist', 'build', 'out', '.venv', 'venv', '__pycache__'];
export interface Root { name: string; path: string }
export interface ScannedFile { file: string; abs: string }
export interface ScanOptions { exclude: string[]; maxFileSizeKB: number }
export interface ScanResult { files: ScannedFile[]; skipped: { file: string; reason: string }[] }

/** ルート相対名。複数ルートのときは先頭にルート名を付ける。 */
export function relName(roots: Root[], root: Root, abs: string): string {
  const rel = path.relative(root.path, abs).split(path.sep).join('/');
  return roots.length > 1 ? `${root.name}/${rel}` : rel;
}

export function isExcluded(rel: string, exclude: string[]): boolean {
  const parts = rel.split('/');
  if (parts.slice(0, -1).some((p) => DEFAULT_EXCLUDES.includes(p))) return true;
  return exclude.some((g) => {
    const re = globToRegExp(g.replace(/\/+$/, ''));
    return parts.some((_, i) => re.test(parts.slice(0, i + 1).join('/')));
  });
}

export async function tooLarge(abs: string, maxKB: number): Promise<string | undefined> {
  const st = await fs.stat(abs);
  return st.size > maxKB * 1024 ? `サイズ超過 ${Math.ceil(st.size / 1024)}KB > ${maxKB}KB` : undefined;
}

export async function scanRoots(roots: Root[], opts: ScanOptions): Promise<ScanResult> {
  const result: ScanResult = { files: [], skipped: [] };
  for (const root of roots) {
    const walk = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch (e) {
        result.skipped.push({ file: relName(roots, root, dir), reason: `読み取れないフォルダ: ${(e as Error).message}` });
        return;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      for (const ent of entries) {
        const abs = path.join(dir, ent.name);
        const rel = path.relative(root.path, abs).split(path.sep).join('/');
        if (ent.isDirectory()) {
          if (!DEFAULT_EXCLUDES.includes(ent.name) && !isExcluded(rel + '/x', opts.exclude)) await walk(abs);
        } else if (ent.isFile() && languageOf(ent.name) && !isExcluded(rel, opts.exclude)) {
          const file = relName(roots, root, abs);
          try {
            const big = await tooLarge(abs, opts.maxFileSizeKB);
            if (big) result.skipped.push({ file, reason: big });
            else result.files.push({ file, abs });
          } catch (e) {
            result.skipped.push({ file, reason: (e as Error).message });
          }
        }
      }
    };
    await walk(root.path);
  }
  return result;
}

/** 絶対パスが既定の除外フォルダの中か。ルートより上の名前は見ない */
export function isExcludedAbs(roots: string[], abs: string): boolean {
  const rels = roots.map((r) => path.relative(r, abs)).filter((r) => !r.startsWith('..') && !path.isAbsolute(r));
  // 入れ子のルートは、いちばん近いルートから見る
  const rel = rels.sort((a, b) => a.length - b.length)[0];
  return rel !== undefined && isExcluded(rel.split(path.sep).join('/'), []);
}
