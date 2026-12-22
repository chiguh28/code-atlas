/** ワークスペースの解析状態。ファイルごとの抽出結果を保持し、変更分だけ再抽出して再リンクする。 */
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { decodeSource } from './decode';
import { extractFile, type ExtractOptions } from './extract';
import { languageOf } from './extract/languages';
import { link, type LinkOptions } from './link';
import type { FileFacts, ProjectModel } from './model';
import { isExcluded, relName, scanRoots, tooLarge, type Root, type ScanOptions } from './scan';

export interface ProjectOptions extends ScanOptions, ExtractOptions, LinkOptions {}

export class Project {
  private facts = new Map<string, FileFacts>();
  private failures = new Map<string, string>();
  constructor(private roots: Root[], private opts: ProjectOptions) {}

  async scan(progress?: (done: number, total: number) => void): Promise<ProjectModel> {
    this.facts.clear();
    this.failures.clear();
    const { files, skipped } = await scanRoots(this.roots, this.opts);
    for (const s of skipped) this.failures.set(s.file, s.reason);
    let done = 0;
    for (const f of files) {
      await this.extract(f.file, f.abs);
      progress?.(++done, files.length);
    }
    return this.model();
  }

  private async extract(file: string, abs: string): Promise<void> {
    this.failures.delete(file);
    try {
      const { text } = decodeSource(await fs.readFile(abs));
      this.facts.set(file, extractFile(file, text, this.opts));
    } catch (e) {
      this.facts.delete(file);
      this.failures.set(file, (e as Error).message);
    }
  }

  /** 保存・追加・削除されたファイルを反映する */
  async update(absPaths: string[]): Promise<ProjectModel> {
    for (const abs of absPaths) {
      const root = this.roots.find((r) => !path.relative(r.path, abs).startsWith('..') && !path.isAbsolute(path.relative(r.path, abs)));
      if (!root) continue;
      const file = relName(this.roots, root, abs);
      const rel = path.relative(root.path, abs).split(path.sep).join('/');
      this.facts.delete(file);
      this.failures.delete(file);
      if (!languageOf(abs) || isExcluded(rel, this.opts.exclude)) continue;
      try {
        const big = await tooLarge(abs, this.opts.maxFileSizeKB);
        if (big) this.failures.set(file, big);
        else await this.extract(file, abs);
      } catch {
        // 削除されたファイル(フォルダごとの削除を含む)
        for (const k of [...this.facts.keys()]) if (k.startsWith(file + '/')) this.facts.delete(k);
      }
    }
    return this.model();
  }

  model(): ProjectModel {
    const model = link([...this.facts.values()], this.opts);
    model.failures = [...this.failures].map(([file, reason]) => ({ file, reason }));
    return model;
  }
}
