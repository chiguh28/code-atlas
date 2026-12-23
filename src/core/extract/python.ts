import { parse, type Node } from '../parser';
import type { AccessKind, FileFacts, Flow, PExpr, Span, InnerCond } from '../model';
import { emptyFacts } from '../model';
import { field, named, snippet, spanOf, union, walkTree } from './common';
import { MUTATORS, ScriptBase, selfRef, superRef } from './script';

const FUNCS = new Set(['function_definition', 'class_definition', 'lambda']);
type Scope = { names: Map<string, string>; globals: Set<string> };

class PyExtractor extends ScriptBase {
  private scopes: Scope[] = [];
  private selfName = 'self';

  private lookup(name: string): string | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      if (this.scopes[i].globals.has(name)) return undefined;
      const id = this.scopes[i].names.get(name);
      if (id) return id;
    }
    return undefined;
  }

  private typeOfValue(n: Node | null): string | undefined {
    if (n?.type !== 'call') return undefined;
    const f = field(n, 'function');
    const name = f?.type === 'identifier' ? f.text : f?.type === 'attribute' ? field(f, 'attribute')?.text : undefined;
    return name && /^[A-Z]/.test(name) ? name : undefined;
  }
  private typeOfAnnotation(n: Node | null): string | undefined {
    if (!n) return undefined;
    return /(?:^|[^\w])([A-Z]\w*)/.exec(n.text.replace(/\b(Optional|Union|List|Dict|Any|Tuple|Set|None|Callable|Iterable|Sequence)\b/g, ''))?.[1];
  }

  // ---- 式 ----
  private expr(n: Node | null, mode: AccessKind | 'none'): PExpr {
    if (!n) return { k: 'none' };
    const rec = (e: PExpr): PExpr => { if (mode !== 'none') this.ctx.access(e, mode, n); return e; };
    switch (n.type) {
      case 'identifier': return rec({ k: 'var', name: n.text, id: this.lookup(n.text), line: n.startPosition.row });
      case 'attribute': {
        const obj = field(n, 'object')!, name = field(n, 'attribute')!.text;
        if (this.cls && obj.type === 'identifier' && obj.text === this.selfName) return rec({ k: 'member', e: selfRef(this.cls.id), name });
        return rec({ k: 'member', e: this.expr(obj, mode === 'none' ? 'none' : 'read'), name });
      }
      case 'subscript': {
        const value = field(n, 'value');
        for (const s of n.childrenForFieldName('subscript')) this.expr(s, 'read');
        return rec({ k: 'index', e: this.expr(value, 'none') });
      }
      case 'call': return this.callExpr(n);
      case 'parenthesized_expression': case 'await': return this.expr(named(n)[0] ?? null, mode);
      case 'integer': case 'float': return { k: 'int', text: n.text };
      case 'string': {
        walkTree(n, (c) => { if (c.type === 'interpolation') { this.expr(field(c, 'expression') ?? named(c)[0] ?? null, 'read'); return false; } return true; });
        return { k: 'none' };
      }
      case 'keyword_argument': return this.expr(field(n, 'value'), mode === 'none' ? 'read' : mode);
      case 'boolean_operator': this.complexity++; this.ctx.innerCond(field(n, 'left'), field(n, 'right'), field(n, 'operator')?.text === 'and'); return union(this.expr(field(n, 'left'), 'read'), this.expr(field(n, 'right'), 'read'));
      case 'conditional_expression': this.complexity++; this.ctx.innerCond(named(n)[1], named(n)[0], true, true); this.ctx.innerCond(named(n)[1], named(n)[2], false, true); for (const c of named(n)) this.expr(c, 'read'); return { k: 'none' };
      case 'for_in_clause': this.complexity++; this.expr(field(n, 'right'), 'read'); return { k: 'none' };
      case 'if_clause': this.complexity++; for (const c of named(n)) this.expr(c, 'read'); return { k: 'none' };
      case 'as_pattern': {
        const value = named(n)[0], alias = field(n, 'alias');
        this.expr(value, 'read');
        if (alias) {
          this.target(alias, 'write', null);
          this.ctx.stmtAssigns.push({ target: snippet(alias, 40), value: snippet(value, 40), at: spanOf(alias), from: spanOf(value) });
        }
        return { k: 'none' };
      }
      case 'lambda': this.expr(field(n, 'body'), 'read'); return { k: 'none' };
      case 'assignment': case 'augmented_assignment': this.assignment(n); return { k: 'none' };
      case 'named_expression': this.expr(field(n, 'value'), 'read'); this.expr(field(n, 'name'), 'write'); return { k: 'none' };
      case 'type': return { k: 'none' };
      default:
        for (const c of named(n)) this.expr(c, mode === 'none' ? 'read' : mode);
        return { k: 'none' };
    }
  }

  private callExpr(n: Node): PExpr {
    const f = field(n, 'function')!;
    let callee: PExpr;
    if (f.type === 'attribute') {
      const obj = field(f, 'object')!, name = field(f, 'attribute')!.text;
      if (this.cls && obj.type === 'identifier' && obj.text === this.selfName) callee = { k: 'member', e: selfRef(this.cls.id), name };
      else if (this.cls && obj.type === 'call' && field(obj, 'function')?.text === 'super') callee = { k: 'member', e: superRef(this.cls.id), name };
      else callee = { k: 'member', e: this.expr(obj, MUTATORS.has(name) ? 'readwrite' : 'read'), name };
    } else if (f.type === 'identifier') {
      callee = { k: 'var', name: f.text, id: this.lookup(f.text), line: f.startPosition.row };
      if (callee.id && !this.facts.functions.some((x) => x.id === (callee as { id?: string }).id)) this.ctx.access(callee, 'read', f);
    } else callee = this.expr(f, 'read');
    const args = field(n, 'arguments');
    const list = args ? (args.type === 'argument_list' ? named(args) : [args]) : [];
    const values = list.map((a) => this.expr(a, 'read'));
    return { k: 'call', call: this.ctx.call({ callee, name: snippet(f, 40), args: values, argAt: list.map((a) => ({ at: spanOf(a), name: a.type === 'keyword_argument' ? field(a, 'name')?.text : undefined })) }, n) };
  }

  private target(n: Node, mode: 'write' | 'readwrite', value: Node | null, typeName?: string, type?: string): PExpr {
    if (n.type === 'identifier') {
      let id = this.lookup(n.text);
      const scope = this.scopes[this.scopes.length - 1];
      if (!id) {
        const isGlobal = !scope || scope.globals.has(n.text);
        if (isGlobal && !this.facts.variables.some((v) => v.id === `${this.facts.file}#${n.text}`)) {
          this.variable(n.text, n, { scope: 'global', typeName, type: type ?? typeName, init: value ? snippet(value, 30) : undefined });
        }
      }
      const e: PExpr = { k: 'var', name: n.text, id };
      const atModule = !scope && this.ctx.fn === this.moduleId && !this.ctx.context.length;
      if (atModule) {
        const fn = this.ctx.fn;
        this.ctx.fn = '';
        this.ctx.access(e, mode, n);
        this.ctx.fn = fn;
      } else this.ctx.access(e, mode, n);
      return e;
    }
    if (n.type === 'attribute') {
      const obj = field(n, 'object')!, name = field(n, 'attribute')!.text;
      if (this.cls && obj.type === 'identifier' && obj.text === this.selfName) {
        this.classField(this.cls, name, field(n, 'attribute')!, typeName, type);
      }
      return this.expr(n, mode);
    }
    if (n.type === 'subscript') return this.expr(n, mode);
    for (const c of named(n)) this.target(c, mode, null);
    return { k: 'none' };
  }

  private assignment(n: Node): void {
    const left = field(n, 'left')!, right = field(n, 'right');
    const augmented = n.type === 'augmented_assignment';
    const annotation = field(n, 'type');
    const rhs = right ? this.expr(right, 'read') : undefined;
    if (!augmented && !right && this.cls && !this.fnName) return;
    const typeName = this.typeOfAnnotation(annotation) ?? this.typeOfValue(right);
    const lhs = this.target(left, augmented ? 'readwrite' : 'write', right, typeName, annotation?.text);
    if (rhs && !augmented) this.ctx.assign(lhs, rhs, n);
    this.ctx.stmtAssigns.push({ target: snippet(left, 40), value: augmented ? snippet(n, 40) : snippet(right, 40), at: spanOf(left), from: right ? spanOf(right) : undefined });
  }

  // ---- 文 ----
  private block(n: Node | null): Flow[] {
    if (!n) return [];
    return n.type === 'block' || n.type === 'module' ? named(n).flatMap((s) => this.stmt(s)) : this.stmt(n);
  }
  private cond(n: Node | null): { text: string; calls: number[]; at?: Span; inner?: InnerCond[] } {
    const r = this.ctx.collect(() => this.expr(n, 'read'), n);
    return { text: snippet(n), calls: r.calls, at: r.at, inner: r.inner };
  }
  private plain(n: Node, f: () => void): Flow[] {
    const r = this.ctx.collect(f, n);
    return [{ k: 'stmt', text: snippet(n), line: n.startPosition.row, calls: r.calls, at: r.at, inner: r.inner, assigns: r.assigns }];
  }

  /** for / while の else 節 */
  private orElse(n: Node): Flow[] {
    const alt = field(n, 'alternative');
    return alt ? this.block(field(alt, 'body')) : [];
  }

  private stmt(n: Node, decorators: string[] = []): Flow[] {
    const line = n.startPosition.row;
    switch (n.type) {
      case 'comment': case 'pass_statement': case 'global_statement': case 'nonlocal_statement': case 'future_import_statement': return [];
      case 'import_statement': case 'import_from_statement': this.importStmt(n); return [];
      case 'function_definition': this.functionDef(n, decorators); return [];
      case 'class_definition': this.classDef(n, decorators); return [];
      case 'decorated_definition': {
        const decos = named(n).filter((c) => c.type === 'decorator').map((c) => c.text.slice(1));
        for (const d of named(n).filter((c) => c.type === 'decorator')) this.plain(d, () => this.expr(named(d)[0] ?? null, 'none'));
        return this.stmt(field(n, 'definition')!, decos);
      }
      case 'expression_statement': return this.plain(n, () => { for (const c of named(n)) this.expr(c, 'none'); });
      case 'if_statement': {
        this.complexity++;
        const c = this.cond(field(n, 'condition'));
        return this.ctx.inContext('branch', () => {
          const then = this.block(field(n, 'consequence'));
          const chain = n.childrenForFieldName('alternative').filter((x): x is Node => !!x);
          const build = (i: number): Flow[] => {
            const a = chain[i];
            if (!a) return [];
            if (a.type === 'else_clause') return this.block(field(a, 'body'));
            this.complexity++;
            const cc = this.cond(field(a, 'condition'));
            const body = this.block(field(a, 'consequence'));
            return [{ k: 'if', cond: cc.text, line: a.startPosition.row, calls: cc.calls, at: cc.at, inner: cc.inner, then: body, else: build(i + 1) }];
          };
          return [{ k: 'if' as const, cond: c.text, line, calls: c.calls, at: c.at, inner: c.inner, then, else: build(0) }];
        });
      }
      case 'for_statement': {
        this.complexity++;
        return this.ctx.inContext('loop', () => {
          const right = field(n, 'right');
          const r = this.ctx.collect(() => { this.expr(right, 'read'); this.target(field(n, 'left')!, 'write', null); }, field(n, 'left'), right);
          return [{ k: 'loop' as const, cond: `for ${snippet(field(n, 'left'), 30)} in ${snippet(right, 30)}`, line, calls: r.calls, at: r.at, inner: r.inner, body: this.block(field(n, 'body')) }, ...this.orElse(n)];
        });
      }
      case 'while_statement': {
        this.complexity++;
        return this.ctx.inContext('loop', () => {
          const c = this.cond(field(n, 'condition'));
          return [{ k: 'loop' as const, cond: c.text, line, calls: c.calls, at: c.at, inner: c.inner, body: this.block(field(n, 'body')) }, ...this.orElse(n)];
        });
      }
      case 'try_statement': {
        const body = this.block(field(n, 'body'));
        const handlers: { label: string; body: Flow[] }[] = [];
        let final: Flow[] = [];
        for (const c of named(n)) {
          if (c.type === 'except_clause' || c.type === 'except_group_clause') {
            this.complexity++;
            const blk = named(c).find((x) => x.type === 'block') ?? null;
            const label = c.text.slice(0, c.text.indexOf(':')).replace(/\s+/g, ' ');
            handlers.push({ label, body: this.ctx.inContext('branch', () => this.block(blk)) });
          } else if (c.type === 'finally_clause') final = this.block(named(c).find((x) => x.type === 'block') ?? null);
          else if (c.type === 'else_clause') body.push(...this.block(field(c, 'body')));
        }
        return [{ k: 'try', line, body, handlers, final }];
      }
      case 'with_statement': {
        const clause = named(n).find((c) => c.type === 'with_clause');
        return [...(clause ? this.plain(clause, () => this.expr(clause, 'read')) : []), ...this.block(field(n, 'body'))];
      }
      case 'match_statement': {
        const subjects = n.childrenForFieldName('subject').filter((x): x is Node => !!x);
        const r = this.ctx.collect(() => subjects.forEach((s) => this.expr(s, 'read')), subjects[0], subjects.at(-1));
        const cases = named(field(n, 'body')!).filter((c) => c.type === 'case_clause').map((c) => {
          this.complexity++;
          const label = named(c).filter((x) => x.type === 'case_pattern').map((x) => x.text).join(', ');
          return { label, body: this.ctx.inContext('branch', () => this.block(field(c, 'consequence'))) };
        });
        return [{ k: 'switch', subject: subjects.map((s) => s.text).join(', '), line, calls: r.calls, at: r.at, inner: r.inner, cases, exclusive: true }];
      }
      case 'return_statement': case 'raise_statement': {
        const r = this.ctx.collect(() => { for (const c of named(n)) this.expr(c, 'read'); }, n);
        return [{ k: 'jump', type: n.type === 'return_statement' ? 'return' : 'throw', text: snippet(n), line, calls: r.calls, at: r.at, inner: r.inner }];
      }
      case 'break_statement': return [{ k: 'jump', type: 'break', text: 'break', line, calls: [] }];
      case 'continue_statement': return [{ k: 'jump', type: 'continue', text: 'continue', line, calls: [] }];
      case 'delete_statement': return this.plain(n, () => { for (const c of named(n)) this.expr(c, 'write'); });
      default: return this.plain(n, () => this.expr(n, 'none'));
    }
  }

  private importStmt(n: Node): void {
    const loc = this.ctx.loc(n);
    const alias = (c: Node) => c.type === 'aliased_import'
      ? { local: field(c, 'alias')!.text, imported: field(c, 'name')!.text }
      : { local: c.text, imported: c.text };
    if (n.type === 'import_statement') {
      for (const c of n.childrenForFieldName('name')) {
        if (!c) continue;
        const a = alias(c);
        this.facts.imports.push({ module: a.imported, names: [{ local: a.local, imported: '*' }], loc });
      }
      return;
    }
    const module = field(n, 'module_name')?.text ?? '';
    const names = n.childrenForFieldName('name').filter((c): c is Node => !!c).map(alias);
    if (named(n).some((c) => c.type === 'wildcard_import')) names.push({ local: '*', imported: '*' });
    this.facts.imports.push({ module, names, loc });
  }

  /** 関数内で代入される名前(Python ではローカル) */
  private assignedNames(body: Node): { locals: Map<string, Node>; globals: Set<string> } {
    const locals = new Map<string, Node>(), globals = new Set<string>();
    const addTarget = (t: Node | null) => {
      if (!t) return;
      if (t.type === 'identifier') { if (!locals.has(t.text)) locals.set(t.text, t); }
      else if (t.type !== 'attribute' && t.type !== 'subscript') named(t).forEach(addTarget);
    };
    walkTree(body, (n) => {
      if (FUNCS.has(n.type)) return false;
      if (n.type === 'global_statement' || n.type === 'nonlocal_statement') named(n).forEach((c) => globals.add(c.text));
      else if (n.type === 'assignment' || n.type === 'augmented_assignment' || n.type === 'for_statement' || n.type === 'for_in_clause') addTarget(field(n, 'left'));
      else if (n.type === 'named_expression') addTarget(field(n, 'name'));
      else if (n.type === 'as_pattern_target') named(n).forEach(addTarget);
      return true;
    });
    return { locals, globals };
  }

  private functionDef(n: Node, decorators: string[]): void {
    const name = field(n, 'name')!.text;
    const isMethod = !!this.cls && !this.fnName;
    const cls = this.cls;
    const nestedInMethod = !!this.cls && !!this.fnName;
    if (nestedInMethod) this.cls = undefined;
    const { fn, restore } = this.beginFunction(name, n, { className: isMethod ? cls!.name : undefined, decorators: decorators.length ? decorators : undefined, isStatic: decorators.includes('staticmethod') });
    this.cls = cls;
    if (isMethod) cls!.methodIds.push(fn.id);
    const body = field(n, 'body')!;
    const { locals, globals } = this.assignedNames(body);
    const scope = { names: new Map<string, string>(), globals };
    this.scopes.push(scope);
    const savedSelf = this.selfName;
    const params = named(field(n, 'parameters')!);
    let index = 0;
    params.forEach((p, i) => {
      const id = p.type === 'identifier' ? p : field(p, 'name') ?? named(p).find((c) => c.type === 'identifier') ?? named(p)[0]?.namedChild(0) ?? null;
      if (!id || id.type !== 'identifier') return;
      if (i === 0 && isMethod && !fn.isStatic) { this.selfName = id.text; return; }
      const typeName = this.typeOfAnnotation(field(p, 'type'));
      const v = this.variable(id.text, id, { scope: 'param', typeName, type: field(p, 'type')?.text, ownerFunctionId: fn.id, paramIndex: index++ }, `${this.fnName}.${id.text}`);
      scope.names.set(id.text, v.id);
      fn.params.push({ name: id.text, type: field(p, 'type')?.text });
    });
    for (const [local, node] of locals) {
      if (globals.has(local) || scope.names.has(local)) continue;
      scope.names.set(local, this.variable(local, node, { scope: 'local', ownerFunctionId: fn.id }, `${this.fnName}.${local}`).id);
    }
    // ローカル変数の型(コンストラクタ代入)
    walkTree(body, (a) => {
      if (FUNCS.has(a.type)) return false;
      if (a.type !== 'assignment') return true;
      const l = field(a, 'left');
      const t = this.typeOfAnnotation(field(a, 'type')) ?? this.typeOfValue(field(a, 'right'));
      const v = l?.type === 'identifier' && t ? this.facts.variables.find((x) => x.id === scope.names.get(l.text)) : undefined;
      if (v) v.typeName = t;
      return true;
    });
    this.facts.flows[fn.id] = this.block(body);
    this.scopes.pop();
    this.selfName = savedSelf;
    restore();
  }

  private classDef(n: Node, decorators: string[]): void {
    const info = this.newClass(field(n, 'name')!.text, n);
    info.decorators = decorators.length ? decorators : undefined;
    const supers = field(n, 'superclasses');
    for (const s of supers ? named(supers) : []) if (s.type !== 'keyword_argument') info.bases.push(s.text.split('.').pop()!);
    const saved = [this.cls, this.fnName, this.scopes] as const;
    this.cls = info;
    this.fnName = '';
    this.scopes = [];
    for (const c of named(field(n, 'body')!)) {
      const a = c.type === 'expression_statement' ? named(c)[0] : undefined;
      const left = a?.type === 'assignment' ? field(a, 'left') : null;
      if (a && left?.type === 'identifier') {
        const ann = field(a, 'type');
        this.classField(info, left.text, left, this.typeOfAnnotation(ann) ?? this.typeOfValue(field(a, 'right')), ann?.text);
      } else this.stmt(c);
    }
    [this.cls, this.fnName, this.scopes] = saved;
  }

  run(root: Node): void {
    this.ctx.fn = this.moduleId;
    const flows: Flow[] = [];
    for (const n of named(root)) {
      const main = n.type === 'if_statement' && /__name__\s*==\s*['"]__main__['"]/.test(field(n, 'condition')?.text ?? '');
      flows.push(...this.stmt(n));
      if (main) this.hasMain = true;
    }
    this.facts.flows[this.moduleId] = flows;
    this.finishModule(root);
    const mod = this.facts.functions.find((f) => f.id === this.moduleId);
    if (mod && this.hasMain) mod.entry = { kind: 'main', label: `__main__ (${this.facts.file})` };
  }
  private hasMain = false;
}

export function extractPython(file: string, source: string): FileFacts {
  const facts = emptyFacts(file, 'python');
  const tree = parse('python', source);
  try {
    new PyExtractor(facts).run(tree.rootNode);
    if (tree.rootNode.hasError) facts.warnings.push(`${file}: 解析できない構文があります(該当部分は図から漏れる可能性があります)`);
  } finally {
    tree.delete();
  }
  return facts;
}
