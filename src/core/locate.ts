/** カーソル位置の識別子が、どの関数・変数かを決める */
import type { ProjectModel } from './model';

export interface Located { functionId?: string; variableId?: string; reason?: string }

/** フィールド(`s.count` の count など)の上なら、その対象か理由を返す */
function locateField(m: ProjectModel, file: string, line: number, word: string, member?: boolean): Located | undefined {
  const onLine = m.accesses.filter((a) => a.loc.file === file && a.loc.line === line);
  const named = (a: (typeof onLine)[number]) => m.variables[a.variableId]?.name === word;
  const inC = /\.[ch]$/i.test(file);
  const owners = [...new Set(onLine.filter((a) => a.field?.split('.').includes(word)).map((a) => m.variables[a.variableId]?.name).filter(Boolean))];
  const refuse = (): Located => ({ reason: `「${word}」はフィールドです。フィールド単位の図は特定できません${owners.length ? `(持ち主の変数 ${owners.join(', ')} の上で実行すると読み書きを確認できます)` : ''}` });
  if (member) {
    const call = m.calls.find((c) => c.loc.file === file && c.loc.line === line && c.calleeId && m.functions[c.calleeId].name === word);
    if (call) return { functionId: call.calleeId };
    if (!inC) {
      // self.x / this.x のフィールド、または モジュール.変数
      const hit = onLine.find((a) => named(a) && m.variables[a.variableId].scope === 'field') ?? onLine.find((a) => named(a) && !a.field);
      if (hit) return { variableId: hit.variableId };
    }
    return refuse();
  }
  if (member === undefined && owners.length && !onLine.some(named)) return refuse();
  // 構造体の定義の中のメンバ名
  const inStruct = Object.values(m.classes).some((c) => (c.kind === 'struct' || c.kind === 'union') && c.file === file && c.loc.line <= line && line <= c.loc.endLine && c.fields.some((f) => f.name === word));
  if (inStruct && !onLine.some(named) && !Object.values(m.variables).some((v) => v.file === file && v.name === word && v.loc.line === line)) return refuse();
  return undefined;
}

/** member: カーソルの語の直前が `.` か `->` のとき true(省略時は行の参照から推定) */
export function locate(m: ProjectModel, file: string, line: number, word: string, member?: boolean): Located {
  if (!m.files.includes(file)) return { reason: `解析対象外のファイルです: ${file}` };
  const field = locateField(m, file, line, word, member);
  if (field) return field;
  const inFile = (f: string) => f === file;
  // 行内の参照と呼び出しから特定する
  const access = m.accesses.find((a) => inFile(a.loc.file) && a.loc.line === line && m.variables[a.variableId]?.name === word && (member !== false || m.variables[a.variableId].scope !== 'field'));
  const call = m.calls.find((c) => inFile(c.loc.file) && c.loc.line === line && c.calleeId && m.functions[c.calleeId].name === word);
  const defFn = Object.values(m.functions).find((f) => f.file === file && f.name === word && f.loc.line <= line && line <= f.loc.line + 2);
  if (defFn) return { functionId: defFn.id };
  if (call) return { functionId: call.calleeId };
  const defVar = Object.values(m.variables).find((v) => v.file === file && v.name === word && v.loc.line === line && (member !== false || v.scope !== 'field'));
  if (defVar) return { variableId: defVar.id };
  if (access) return { variableId: access.variableId };
  // 名前から: 囲んでいる関数のローカル → 同じファイル → 全体
  const enclosing = Object.values(m.functions).filter((f) => f.file === file && !f.isModule && f.loc.line <= line && line <= f.loc.endLine)
    .sort((a, b) => b.loc.line - a.loc.line)[0];
  // 修飾の無い名前は、Python/JS/TS のフィールドを指さない
  const vars = Object.values(m.variables).filter((v) => v.name === word && (member !== false || v.scope !== 'field'));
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
