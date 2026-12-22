/** カーソル位置の識別子が、どの関数・変数かを決める */
import type { ProjectModel } from './model';

export interface Located { functionId?: string; variableId?: string; reason?: string }

export function locate(m: ProjectModel, file: string, line: number, word: string): Located {
  if (!m.files.includes(file)) return { reason: `解析対象外のファイルです: ${file}` };
  const inFile = (f: string) => f === file;
  // 行内の参照と呼び出しから特定する
  const access = m.accesses.find((a) => inFile(a.loc.file) && a.loc.line === line && m.variables[a.variableId]?.name === word);
  const call = m.calls.find((c) => inFile(c.loc.file) && c.loc.line === line && c.calleeId && m.functions[c.calleeId].name === word);
  const defFn = Object.values(m.functions).find((f) => f.file === file && f.name === word && f.loc.line <= line && line <= f.loc.line + 2);
  if (defFn) return { functionId: defFn.id };
  if (call) return { functionId: call.calleeId };
  const defVar = Object.values(m.variables).find((v) => v.file === file && v.name === word && v.loc.line === line);
  if (defVar) return { variableId: defVar.id };
  if (access) return { variableId: access.variableId };
  // 名前から: 囲んでいる関数のローカル → 同じファイル → 全体
  const enclosing = Object.values(m.functions).filter((f) => f.file === file && !f.isModule && f.loc.line <= line && line <= f.loc.endLine)
    .sort((a, b) => b.loc.line - a.loc.line)[0];
  const vars = Object.values(m.variables).filter((v) => v.name === word);
  const fns = Object.values(m.functions).filter((f) => f.name === word);
  const local = enclosing && vars.find((v) => v.ownerFunctionId === enclosing.id);
  if (local) return { variableId: local.id };
  const sameVar = vars.find((v) => v.file === file && !v.ownerFunctionId);
  const sameFn = fns.find((f) => f.file === file);
  if (sameFn) return { functionId: sameFn.id };
  if (sameVar) return { variableId: sameVar.id };
  const fn = fns.find((f) => !f.isStatic) ?? fns[0];
  if (fn) return { functionId: fn.id };
  const v = vars.find((x) => !x.ownerFunctionId);
  if (v) return { variableId: v.id };
  return { reason: `「${word}」は解析できた関数・変数ではありません(型名・キーワード・外部の名前などは対象外です)` };
}
