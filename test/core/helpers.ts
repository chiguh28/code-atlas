import * as path from 'node:path';
import { initParser } from '../../src/core/parser';
import { Project, type ProjectOptions } from '../../src/core/project';
import { extractFile } from '../../src/core/extract';
import { link } from '../../src/core/link';
import type { ProjectModel } from '../../src/core/model';

export const fixtures = path.resolve(__dirname, '../fixtures');
export const options: ProjectOptions = { exclude: [], maxFileSizeKB: 1024 };
export async function load(dir: string): Promise<ProjectModel> {
  await initParser();
  const p = path.join(fixtures, dir);
  return new Project([{ name: dir, path: p }], options).scan();
}
export async function fromSources(files: Record<string, string>): Promise<ProjectModel> {
  await initParser();
  return link(Object.entries(files).map(([f, s]) => extractFile(f, s)));
}
export const fnId = (m: ProjectModel, name: string, file?: string) => {
  const f = Object.values(m.functions).find((x) => x.name === name && (!file || x.file === file));
  if (!f) throw new Error(`関数がありません: ${name} ${file ?? ''}`);
  return f.id;
};
export const varId = (m: ProjectModel, name: string, file?: string) => {
  const v = Object.values(m.variables).find((x) => x.name === name && (!file || x.file === file));
  if (!v) throw new Error(`変数がありません: ${name} ${file ?? ''}`);
  return v.id;
};
/** 変数へのアクセスを "関数:種別:経路:確実度" の形にする */
export const accessesOf = (m: ProjectModel, name: string) => {
  const id = varId(m, name);
  return m.accesses.filter((a) => a.variableId === id)
    .map((a) => `${a.functionId ? m.functions[a.functionId].name : '-'}:${a.kind}:${a.via}:${a.certainty}`);
};
export const callsFrom = (m: ProjectModel, name: string, file?: string) => {
  const id = fnId(m, name, file);
  return m.calls.filter((c) => c.callerId === id)
    .map((c) => `${c.calleeId ? m.functions[c.calleeId].name : c.calleeText}:${c.via}:${c.certainty}`);
};
