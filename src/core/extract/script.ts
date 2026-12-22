/** Python / JS / TS の抽出で共通の部分 */
import type { Node } from '../parser';
import type { ClassInfo, FileFacts, FunctionInfo, PExpr, VariableInfo } from '../model';
import { Ctx } from './common';

export const MUTATORS = new Set(['append', 'extend', 'insert', 'pop', 'popleft', 'appendleft', 'remove', 'discard', 'clear', 'update', 'add', 'setdefault', 'push', 'splice', 'shift', 'unshift', 'set', 'delete', 'sort', 'reverse']);
export const selfRef = (classId: string): PExpr => ({ k: 'var', name: '<self>', id: classId });
export const superRef = (classId: string): PExpr => ({ k: 'var', name: '<super>', id: classId });

export class ScriptBase {
  protected ctx: Ctx;
  protected complexity = 1;
  protected fnName = '';
  protected cls: ClassInfo | undefined;
  readonly moduleId: string;
  constructor(protected facts: FileFacts) {
    this.ctx = new Ctx(facts);
    this.moduleId = `${facts.file}#<module>`;
  }

  protected newClass(name: string, n: Node, kind: ClassInfo['kind'] = 'class'): ClassInfo {
    const info: ClassInfo = { id: this.ctx.uniqueId(`${this.facts.file}#${name}`, n.startPosition.row), name, file: this.facts.file, loc: this.ctx.loc(n), kind, fields: [], methodIds: [], bases: [], uses: [] };
    this.facts.classes.push(info);
    return info;
  }

  protected variable(name: string, n: Node, extra: Partial<VariableInfo> & { scope: VariableInfo['scope'] }, qualified = name): VariableInfo {
    const v: VariableInfo = {
      id: this.ctx.uniqueId(`${this.facts.file}#${qualified}`, n.startPosition.row), name, file: this.facts.file, loc: this.ctx.loc(n),
      isVolatile: false, isPointer: false, ...extra,
    };
    this.facts.variables.push(v);
    return v;
  }

  /** クラスのフィールドを登録する(同じ名前は1つ) */
  protected classField(cls: ClassInfo, name: string, n: Node, typeName?: string, type?: string): void {
    const existing = cls.fields.find((f) => f.name === name);
    if (existing) {
      if (typeName && !existing.typeName) {
        existing.typeName = typeName;
        const v = this.facts.variables.find((x) => x.scope === 'field' && x.className === cls.id && x.name === name);
        if (v) v.typeName = typeName;
      }
      return;
    }
    cls.fields.push({ name, typeName, type: type ?? typeName });
    if (typeName) cls.uses.push(typeName);
    this.variable(name, n, { scope: 'field', typeName, type: type ?? typeName, className: cls.id }, `${cls.name}.${name}`);
  }

  protected beginFunction(name: string, n: Node, extra: Partial<FunctionInfo> = {}): { fn: FunctionInfo; restore: () => void } {
    const owner = this.cls ? `${this.cls.name}.${name}` : this.fnName ? `${this.fnName}.${name}` : name;
    const fn: FunctionInfo = {
      id: this.ctx.uniqueId(`${this.facts.file}#${owner}`, n.startPosition.row), name, file: this.facts.file, loc: this.ctx.loc(n),
      params: [], isStatic: false, complexity: 1, ...extra,
    };
    this.facts.functions.push(fn);
    const saved = [this.ctx.fn, this.fnName, this.complexity, this.ctx.context] as const;
    this.ctx.fn = fn.id;
    this.fnName = owner;
    this.complexity = 1;
    this.ctx.context = [];
    return {
      fn,
      restore: () => {
        fn.complexity = this.complexity;
        [this.ctx.fn, this.fnName, this.complexity, this.ctx.context] = saved;
      },
    };
  }

  /** トップレベルに呼び出しや参照があれば、モジュール自体を関数として追加する */
  protected finishModule(n: Node): void {
    const id = this.moduleId;
    const used = this.facts.calls.some((c) => c.fn === id) || this.facts.accesses.some((a) => a.fn === id);
    if (!used) {
      delete this.facts.flows[id];
      return;
    }
    const base = this.facts.file.split('/').pop()!;
    const loc = this.ctx.loc(n);
    this.facts.functions.push({ id, name: `<${base}>`, file: this.facts.file, loc, params: [], isStatic: true, complexity: this.complexity, isModule: true });
  }
}
