import { parse, type Node } from '../parser';
import type { AccessKind, ClassInfo, FileFacts, Flow, FunctionInfo, PExpr, VariableInfo, Span, InnerCond } from '../model';
import { emptyFacts } from '../model';
import { field, named, snippet, spanOf, union, walkTree } from './common';
import { MUTATORS, ScriptBase, selfRef, superRef } from './script';
import type { Grammar } from './languages';

const FUNC_EXPR = new Set(['arrow_function', 'function_expression', 'function', 'generator_function']);
/** コールバックの return は、囲む関数ではなくその1回分を終える */
function endOfCallback(flows: Flow[], type: 'continue' | 'break' = 'continue'): Flow[] {
  return flows.map((s): Flow => {
    switch (s.k) {
      case 'jump': return s.type === 'return' ? { ...s, type } : s;
      case 'if': return { ...s, then: endOfCallback(s.then, type), else: endOfCallback(s.else, type) };
      case 'loop': return s.cond === '(コールバック)' ? s : { ...s, body: endOfCallback(s.body, 'break') };
      case 'switch': return { ...s, cases: s.cases.map((c) => ({ ...c, body: endOfCallback(c.body, type) })) };
      case 'try': return { ...s, body: endOfCallback(s.body, type), handlers: s.handlers.map((h) => ({ ...h, body: endOfCallback(h.body, type) })), final: endOfCallback(s.final, type) };
      default: return s;
    }
  });
}
const unwrap = (n: Node | null): Node | null => {
  while (n && ['parenthesized_expression', 'as_expression', 'satisfies_expression', 'non_null_expression', 'type_assertion', 'await_expression'].includes(n.type)) {
    n = n.type === 'type_assertion' ? named(n)[named(n).length - 1] : named(n)[0] ?? null;
  }
  return n;
};
const requireOf = (n: Node | null): string | undefined => {
  n = unwrap(n);
  if (n?.type !== 'call_expression' || !['require', 'import'].includes(field(n, 'function')?.text ?? '')) return undefined;
  const a = named(field(n, 'arguments')!)[0];
  return a?.type === 'string' ? a.text.slice(1, -1) : undefined;
};

class JsExtractor extends ScriptBase {
  private scopes: Map<string, string>[] = [];

  private lookup(name: string): string | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const id = this.scopes[i].get(name);
      if (id) return id;
    }
    return undefined;
  }

  private typeFromAnnotation(n: Node | null | undefined): { type?: string; typeName?: string } {
    if (!n) return {};
    const type = n.text.replace(/^\s*:\s*/, '');
    const typeName = /^([A-Z]\w*)/.exec(type.replace(/\s*\|\s*(null|undefined)/g, ''))?.[1];
    return { type, typeName: typeName && !/^(Array|Map|Set|Promise|Record|String|Number|Boolean|Object|Function)$/.test(typeName) ? typeName : undefined };
  }
  private typeOfValue(n: Node | null): string | undefined {
    n = unwrap(n);
    if (n?.type !== 'new_expression') return undefined;
    const c = field(n, 'constructor')!;
    const name = c.type === 'member_expression' ? field(c, 'property')!.text : c.text;
    return /^(Array|Map|Set|Promise|Object|Error|Date|RegExp|WeakMap|WeakSet)$/.test(name) ? undefined : name;
  }

  // ---- 式 ----
  private expr(n: Node | null, mode: AccessKind | 'none'): PExpr {
    if (!n) return { k: 'none' };
    const rec = (e: PExpr): PExpr => { if (mode !== 'none') this.ctx.access(e, mode, n); return e; };
    switch (n.type) {
      case 'identifier': case 'shorthand_property_identifier': case 'shorthand_property_identifier_pattern':
        return rec({ k: 'var', name: n.text, id: this.lookup(n.text), line: n.startPosition.row });
      case 'number': return { k: 'int', text: n.text };
      case 'member_expression': {
        const obj = field(n, 'object')!, name = field(n, 'property')!.text;
        if (this.cls && obj.type === 'this') return rec({ k: 'member', e: selfRef(this.cls.id), name });
        return rec({ k: 'member', e: this.expr(obj, mode === 'none' ? 'none' : 'read'), name });
      }
      case 'subscript_expression': {
        this.expr(field(n, 'index'), 'read');
        return rec({ k: 'index', e: this.expr(field(n, 'object'), 'none') });
      }
      case 'call_expression': case 'new_expression': return this.callExpr(n);
      case 'parenthesized_expression': case 'as_expression': case 'satisfies_expression': case 'non_null_expression': case 'await_expression': case 'type_assertion':
        return this.expr(unwrap(n), mode);
      case 'assignment_expression': case 'augmented_assignment_expression': return this.assignment(n);
      case 'update_expression': return this.expr(field(n, 'argument'), 'readwrite');
      case 'binary_expression': {
        const op = field(n, 'operator')?.text ?? '';
        const logical = op === '&&' || op === '||' || op === '??';
        if (logical) { this.complexity++; this.ctx.innerCond(field(n, 'left'), field(n, 'right'), op === '&&'); }
        const l = this.expr(field(n, 'left'), 'read'), r = this.expr(field(n, 'right'), 'read');
        return logical ? union(l, r) : { k: 'none' };
      }
      case 'ternary_expression': {
        this.complexity++;
        this.expr(field(n, 'condition'), 'read');
        this.ctx.innerCond(field(n, 'condition'), field(n, 'consequence'), true, true);
        this.ctx.innerCond(field(n, 'condition'), field(n, 'alternative'), false, true);
        return union(this.expr(field(n, 'consequence'), 'read'), this.expr(field(n, 'alternative'), 'read'));
      }
      case 'arrow_function': case 'function_expression': case 'function': case 'generator_function':
        this.inline(n);
        return { k: 'none' };
      case 'class': this.classDecl(n); return { k: 'none' };
      case 'pair': this.expr(field(n, 'value'), 'read'); return { k: 'none' };
      case 'type_annotation': case 'type_arguments': case 'comment': case 'string': case 'regex': case 'property_identifier': return { k: 'none' };
      default:
        for (const c of named(n)) this.expr(c, mode === 'none' ? 'read' : mode);
        return { k: 'none' };
    }
  }

  /** 無名のコールバックは、書かれている関数の一部として扱う */
  private inline(n: Node): void {
    const scope = new Map<string, string>();
    const params = field(n, 'parameters') ?? field(n, 'parameter');
    this.scopes.push(scope);
    if (params) for (const id of this.patternNames(params)) scope.set(id.text, this.variable(id.text, id, { scope: 'local', ownerFunctionId: this.ctx.fn }, `${this.fnName}.${id.text}`).id);
    const body = field(n, 'body');
    // list.forEach((x) => ...) の x は list から来る
    const call = n.parent?.parent, callee = call?.type === 'call_expression' ? field(call, 'function') : null;
    const from = callee?.type === 'member_expression' ? field(callee, 'object') : null;
    if (from && params) for (const id of this.patternNames(params)) {
      this.ctx.access({ k: 'var', name: id.text, id: scope.get(id.text) }, 'write', id);
      this.ctx.stmtAssigns.push({ target: id.text, value: snippet(from, 40), at: spanOf(id), from: spanOf(from) });
    }
    if (body?.type === 'statement_block') {
      const flows = this.block(body);
      if (flows.length) this.ctx.stmtCallbacks.push({ k: 'loop', cond: '(コールバック)', line: n.startPosition.row, calls: [], body: endOfCallback(flows) });
    }
    else this.expr(body, 'read');
    this.scopes.pop();
  }

  private patternNames(n: Node): Node[] {
    const out: Node[] = [];
    walkTree(n, (c) => {
      if (c.type === 'identifier' || c.type === 'shorthand_property_identifier_pattern') out.push(c);
      if (c.type === 'type_annotation') return false;
      if (c.type === 'assignment_pattern' || c.type === 'object_assignment_pattern') { out.push(...this.patternNames(field(c, 'left')!)); return false; }
      return true;
    });
    return out;
  }

  private callExpr(n: Node): PExpr {
    const isNew = n.type === 'new_expression';
    let f = unwrap(field(n, isNew ? 'constructor' : 'function'))!;
    const module = requireOf(n);
    if (module !== undefined) return { k: 'none' };
    let callee: PExpr;
    if (f.type === 'member_expression') {
      const obj = field(f, 'object')!, name = field(f, 'property')!.text;
      if (this.cls && obj.type === 'this') callee = { k: 'member', e: selfRef(this.cls.id), name };
      else if (this.cls && obj.type === 'super') callee = { k: 'member', e: superRef(this.cls.id), name };
      else callee = { k: 'member', e: this.expr(obj, MUTATORS.has(name) ? 'readwrite' : 'read'), name };
    } else if (f.type === 'super' && this.cls) callee = { k: 'member', e: superRef(this.cls.id), name: 'constructor' };
    else if (f.type === 'identifier') {
      callee = { k: 'var', name: f.text, id: this.lookup(f.text), line: f.startPosition.row };
      if (callee.id && !this.facts.functions.some((x) => x.id === (callee as { id?: string }).id)) this.ctx.access(callee, 'read', f);
    } else callee = this.expr(f, 'read');
    const args = field(n, 'arguments');
    const list = args ? (args.type === 'arguments' ? named(args) : [args]) : [];
    const values = list.map((a) => this.expr(a, 'read'));
    return { k: 'call', call: this.ctx.call({ callee, name: snippet(f, 40), args: values, argAt: list.map((a) => ({ at: spanOf(a) })), isNew }, n) };
  }

  private assignment(n: Node): PExpr {
    const left = unwrap(field(n, 'left'))!, right = field(n, 'right')!;
    const augmented = n.type === 'augmented_assignment_expression';
    // module.exports.x = function () {} / obj.x = () => {}
    if (!augmented && FUNC_EXPR.has(right.type) && left.type === 'member_expression' && !this.fnName && !this.cls) {
      this.functionDecl(right, field(left, 'property')!.text);
      return { k: 'none' };
    }
    const rhs = this.expr(right, 'read');
    if (this.cls && left.type === 'member_expression' && field(left, 'object')?.type === 'this') {
      this.classField(this.cls, field(left, 'property')!.text, field(left, 'property')!, this.typeOfValue(right) ?? this.varType(rhs));
    }
    const lhs = left.type === 'object_pattern' || left.type === 'array_pattern'
      ? (this.patternNames(left).forEach((id) => this.expr(id, 'write')), { k: 'none' } as PExpr)
      : this.expr(left, augmented ? 'readwrite' : 'write');
    if (!augmented) this.ctx.assign(lhs, rhs, n);
    this.ctx.stmtAssigns.push({ target: snippet(left, 40), value: augmented ? snippet(n, 40) : snippet(right, 40), at: spanOf(left), from: spanOf(right) });
    return lhs;
  }
  private varType(e: PExpr): string | undefined {
    return e.k === 'var' && e.id ? this.facts.variables.find((v) => v.id === e.id)?.typeName : undefined;
  }

  private declaration(n: Node): void {
    const atTop = !this.fnName && !this.scopes.length;
    const isConst = n.child(0)?.text === 'const';
    for (const d of named(n)) {
      if (d.type !== 'variable_declarator') continue;
      const nameNode = field(d, 'name')!;
      const value = field(d, 'value');
      const module = requireOf(value);
      if (module !== undefined) {
        const names = nameNode.type === 'identifier'
          ? [{ local: nameNode.text, imported: '*' }]
          : named(nameNode).map((p) => p.type === 'pair_pattern' ? { local: field(p, 'value')!.text, imported: field(p, 'key')!.text } : { local: p.text, imported: p.text });
        this.facts.imports.push({ module, names, loc: this.ctx.loc(d) });
        continue;
      }
      const fnValue = unwrap(value);
      if (nameNode.type === 'identifier' && fnValue && FUNC_EXPR.has(fnValue.type)) {
        this.functionDecl(fnValue, nameNode.text);
        continue;
      }
      if (nameNode.type === 'identifier' && fnValue?.type === 'class') { this.classDecl(fnValue, nameNode.text); continue; }
      const t = this.typeFromAnnotation(field(d, 'type'));
      const ids = nameNode.type === 'identifier' ? [nameNode] : this.patternNames(nameNode);
      const rhs = value ? this.expr(value, 'read') : undefined;
      for (const id of ids) {
        const typeName = t.typeName ?? this.typeOfValue(value);
        const extra: Partial<VariableInfo> & { scope: VariableInfo['scope'] } = atTop
          ? { scope: 'global', typeName, type: t.type ?? typeName, isConst }
          : { scope: 'local', typeName, type: t.type ?? typeName, isConst, ownerFunctionId: this.ctx.fn };
        const v = this.variable(id.text, id, { ...extra, init: value && ids.length === 1 ? snippet(value, 30) : undefined }, atTop ? id.text : `${this.fnName}.${id.text}`);
        if (!atTop) this.scopes[this.scopes.length - 1]?.set(id.text, v.id);
        if (value) {
          const lhs: PExpr = { k: 'var', name: id.text, id: atTop ? undefined : v.id };
          const fn = this.ctx.fn;
          if (atTop) this.ctx.fn = '';
          this.ctx.access(lhs, 'write', id);
          this.ctx.fn = fn;
          this.ctx.assign(lhs, rhs!, d, 'init');
          this.ctx.stmtAssigns.push({ target: id.text, value: snippet(value, 40), at: spanOf(id), from: spanOf(value) });
        }
      }
      // const api = { start() {}, stop: () => {} }
      if (atTop && value?.type === 'object') {
        for (const m of named(value)) {
          if (m.type === 'method_definition') this.functionDecl(m, field(m, 'name')!.text);
          else if (m.type === 'pair' && FUNC_EXPR.has(field(m, 'value')?.type ?? '')) this.functionDecl(field(m, 'value')!, field(m, 'key')!.text);
        }
      }
    }
  }

  // ---- 文 ----
  private block(n: Node | null): Flow[] {
    if (!n) return [];
    if (n.type !== 'statement_block') return this.stmt(n);
    this.scopes.push(new Map());
    const out = named(n).flatMap((s) => this.stmt(s));
    this.scopes.pop();
    return out;
  }
  private cond(n: Node | null): { text: string; calls: number[]; at?: Span; inner?: InnerCond[] } {
    const r = this.ctx.collect(() => this.expr(n, 'read'), n);
    return { text: snippet(n).replace(/^\((.*)\)$/, '$1'), calls: r.calls, at: r.at, inner: r.inner };
  }
  private plain(n: Node, f: () => void): Flow[] {
    const r = this.ctx.collect(f, n);
    return [{ k: 'stmt', text: snippet(n), line: n.startPosition.row, calls: r.calls, at: r.at, inner: r.inner, assigns: r.assigns }, ...r.callbacks];
  }

  private stmt(n: Node): Flow[] {
    const line = n.startPosition.row;
    switch (n.type) {
      case 'comment': case 'empty_statement': return [];
      case 'import_statement': this.importStmt(n); return [];
      case 'export_statement': {
        const source = field(n, 'source');
        if (source) {
          this.facts.imports.push({ module: source.text.slice(1, -1), names: [{ local: '*', imported: '*' }], loc: this.ctx.loc(n) });
          return [];
        }
        const decorators = named(n).filter((c) => c.type === 'decorator').map((c) => c.text.slice(1));
        const d = field(n, 'declaration') ?? field(n, 'value');
        if (n.children.some((c) => c?.type === 'default') && d) {
          const name = d.type === 'identifier' ? d.text : field(d, 'name')?.text;
          if (name) (this.facts.exportAs ??= {}).default = name;
        }
        for (const clause of named(n)) {
          if (clause.type !== 'export_clause') continue;
          for (const s of named(clause)) {
            const local = field(s, 'name')?.text, as = field(s, 'alias')?.text;
            if (local && as) (this.facts.exportAs ??= {})[as] = local;
          }
        }
        if (!d) return [];
        if (FUNC_EXPR.has(d.type)) { this.functionDecl(d, field(d, 'name')?.text ?? 'default'); return []; }
        if (d.type === 'class_declaration' || d.type === 'class') { this.classDecl(d, undefined, decorators); return []; }
        return this.stmt(d);
      }
      case 'function_declaration': case 'generator_function_declaration': this.functionDecl(n, field(n, 'name')!.text); return [];
      case 'class_declaration': case 'abstract_class_declaration': this.classDecl(n); return [];
      case 'interface_declaration': {
        const info = this.newClass(field(n, 'name')!.text, n, 'interface');
        for (const c of named(n)) if (c.type === 'extends_type_clause') for (const t of named(c)) info.bases.push(t.text.replace(/<.*$/s, ''));
        for (const m of named(field(n, 'body')!)) {
          const name = field(m, 'name')?.text;
          if (!name) continue;
          const t = this.typeFromAnnotation(field(m, 'type'));
          info.fields.push({ name: m.type === 'method_signature' ? `${name}()` : name, ...t });
          if (t.typeName) info.uses.push(t.typeName);
        }
        return [];
      }
      case 'enum_declaration': {
        const info = this.newClass(field(n, 'name')!.text, n, 'enum');
        for (const m of named(field(n, 'body')!)) {
          const name = field(m, 'name')?.text ?? m.text;
          info.fields.push({ name });
          this.facts.enumConstants.push(`${info.name}.${name}`);
        }
        return [];
      }
      case 'type_alias_declaration': case 'ambient_declaration': case 'function_signature': return [];
      case 'lexical_declaration': case 'variable_declaration': return this.plain(n, () => this.declaration(n));
      case 'expression_statement': return this.plain(n, () => this.expr(named(n)[0] ?? null, 'none'));
      case 'statement_block': return this.block(n);
      case 'if_statement': {
        this.complexity++;
        const c = this.cond(field(n, 'condition'));
        const alt = field(n, 'alternative');
        return this.ctx.inContext('branch', () => [{
          k: 'if' as const, cond: c.text, line, calls: c.calls, at: c.at, inner: c.inner, then: this.block(field(n, 'consequence')),
          else: alt ? this.block(alt.type === 'else_clause' ? named(alt)[0] ?? null : alt) : [],
        }]);
      }
      case 'while_statement': case 'do_statement':
        this.complexity++;
        return this.ctx.inContext('loop', () => {
          const c = this.cond(field(n, 'condition'));
          return [{ k: 'loop' as const, cond: c.text, line, calls: c.calls, at: c.at, inner: c.inner, body: this.block(field(n, 'body')), doWhile: n.type === 'do_statement' }];
        });
      case 'for_statement': {
        this.complexity++;
        this.scopes.push(new Map());
        const init = field(n, 'initializer');
        const pre = init && init.type !== 'empty_statement' ? this.stmt(init) : [];
        const loop = this.ctx.inContext('loop', (): Flow => {
          const cond = field(n, 'condition');
          const c = this.cond(cond);
          const body = this.block(field(n, 'body'));
          const upd = field(n, 'increment');
          if (upd) body.push(...this.plain(upd, () => this.expr(upd, 'none')).map((s) => ({ ...s, update: true })));
          return { k: 'loop', cond: c.text.replace(/;$/, ''), line, calls: c.calls, at: c.at, inner: c.inner, body };
        });
        this.scopes.pop();
        return [...pre, loop];
      }
      case 'for_in_statement': {
        this.complexity++;
        this.scopes.push(new Map());
        const left = field(n, 'left')!, right = field(n, 'right');
        if (field(n, 'kind')) for (const id of this.patternNames(left)) this.scopes[this.scopes.length - 1].set(id.text, this.variable(id.text, id, { scope: 'local', ownerFunctionId: this.ctx.fn }, `${this.fnName}.${id.text}`).id);
        const r = this.ctx.collect(() => { this.expr(right, 'read'); for (const id of this.patternNames(left)) this.expr(id, 'write'); }, left, right);
        const out: Flow = this.ctx.inContext('loop', () => ({ k: 'loop', cond: `for ${snippet(left, 30)} ${field(n, 'operator')?.text ?? 'of'} ${snippet(right, 30)}`, line, calls: r.calls, at: r.at, inner: r.inner, body: this.block(field(n, 'body')) }));
        this.scopes.pop();
        return [out];
      }
      case 'switch_statement': {
        const c = this.cond(field(n, 'value'));
        return this.ctx.inContext('branch', () => {
          const cases: { label: string; body: Flow[] }[] = [];
          let pending: string[] = [];
          this.scopes.push(new Map());
          for (const cs of named(field(n, 'body')!)) {
            const value = field(cs, 'value');
            if (value) { this.complexity++; this.expr(value, 'read'); }
            pending.push(value ? snippet(value, 30) : 'default');
            const stmts = cs.childrenForFieldName('body').filter((s): s is Node => !!s && s.type !== 'comment');
            if (!stmts.length) continue;
            cases.push({ label: pending.join(' / '), body: stmts.flatMap((s) => this.stmt(s)) });
            pending = [];
          }
          if (pending.length) cases.push({ label: pending.join(' / '), body: [] });
          this.scopes.pop();
          return [{ k: 'switch' as const, subject: c.text, line, calls: c.calls, at: c.at, inner: c.inner, cases }];
        });
      }
      case 'try_statement': {
        const body = this.block(field(n, 'body'));
        const handler = field(n, 'handler');
        const handlers = [];
        if (handler) {
          this.complexity++;
          const scope = new Map<string, string>();
          this.scopes.push(scope);
          const p = field(handler, 'parameter');
          if (p) for (const id of this.patternNames(p)) scope.set(id.text, this.variable(id.text, id, { scope: 'local', ownerFunctionId: this.ctx.fn }, `${this.fnName}.${id.text}`).id);
          handlers.push({ label: `catch ${p?.text ?? ''}`.trim(), body: this.ctx.inContext('branch', () => this.block(field(handler, 'body'))) });
          this.scopes.pop();
        }
        const fin = field(n, 'finalizer');
        return [{ k: 'try', line, body, handlers, final: fin ? this.block(field(fin, 'body')) : [] }];
      }
      case 'return_statement': case 'throw_statement': {
        const r = this.ctx.collect(() => { for (const c of named(n)) this.expr(c, 'read'); }, n);
        return [...r.callbacks, { k: 'jump', type: n.type === 'return_statement' ? 'return' : 'throw', text: snippet(n).replace(/;$/, ''), line, calls: r.calls, at: r.at, inner: r.inner }];
      }
      case 'break_statement': return [{ k: 'jump', type: 'break', text: 'break', line, calls: [] }];
      case 'continue_statement': return [{ k: 'jump', type: 'continue', text: 'continue', line, calls: [] }];
      case 'labeled_statement': return this.block(field(n, 'body'));
      default: return this.plain(n, () => this.expr(n, 'none'));
    }
  }

  private importStmt(n: Node): void {
    const source = field(n, 'source')?.text.slice(1, -1);
    if (source === undefined) return;
    const names: { local: string; imported: string }[] = [];
    for (const clause of named(n)) {
      if (clause.type !== 'import_clause') continue;
      for (const c of named(clause)) {
        if (c.type === 'identifier') names.push({ local: c.text, imported: 'default' });
        else if (c.type === 'namespace_import') names.push({ local: named(c)[0].text, imported: '*' });
        else for (const s of named(c)) if (s.type === 'import_specifier') names.push({ local: (field(s, 'alias') ?? field(s, 'name'))!.text, imported: field(s, 'name')!.text });
      }
    }
    this.facts.imports.push({ module: source, names, loc: this.ctx.loc(n) });
  }

  private functionDecl(n: Node, name: string, decorators: string[] = []): FunctionInfo {
    const isMethod = !!this.cls && !this.fnName;
    const isStatic = n.children.some((c) => c?.type === 'static') || n.parent?.children.some((c) => c?.type === 'static') === true;
    const { fn, restore } = this.beginFunction(name, n, { className: isMethod ? this.cls!.name : undefined, isStatic, decorators: decorators.length ? decorators : undefined });
    if (isMethod) this.cls!.methodIds.push(fn.id);
    const savedScopes = this.scopes;
    const scope = new Map<string, string>();
    this.scopes = [...savedScopes, scope];
    const params = field(n, 'parameters') ?? field(n, 'parameter');
    let index = 0;
    for (const p of params ? (params.type === 'identifier' ? [params] : named(params)) : []) {
      const pattern = field(p, 'pattern') ?? (p.type === 'assignment_pattern' ? field(p, 'left') : p);
      const t = this.typeFromAnnotation(field(p, 'type'));
      const property = p.children.some((c) => c?.type === 'accessibility_modifier' || c?.type === 'readonly');
      for (const id of pattern ? this.patternNames(pattern) : []) {
        const v = this.variable(id.text, id, { scope: 'param', ...t, ownerFunctionId: fn.id, paramIndex: index++ }, `${this.fnName}.${id.text}`);
        scope.set(id.text, v.id);
        fn.params.push({ name: id.text, type: t.type });
        if (property && this.cls) this.classField(this.cls, id.text, id, t.typeName, t.type);
      }
    }
    const body = field(n, 'body');
    if (body?.type === 'statement_block') this.facts.flows[fn.id] = this.block(body);
    else if (body) this.facts.flows[fn.id] = this.plain(body, () => this.expr(body, 'read')).map((s) => (s.k === 'stmt' ? { ...s, returns: true } : s));
    this.scopes = savedScopes;
    restore();
    return fn;
  }

  private classDecl(n: Node, name?: string, outerDecorators: string[] = []): void {
    const info: ClassInfo = this.newClass(name ?? field(n, 'name')?.text ?? 'default', n);
    const decorators = [...outerDecorators, ...named(n).filter((c) => c.type === 'decorator').map((c) => c.text.slice(1))];
    info.decorators = decorators.length ? decorators : undefined;
    const heritage = named(n).find((c) => c.type === 'class_heritage');
    if (heritage) {
      const clauses = named(heritage).filter((c) => c.type === 'extends_clause' || c.type === 'implements_clause');
      const values = clauses.length ? clauses.flatMap((c) => named(c).filter((x) => x.type !== 'type_arguments')) : named(heritage);
      for (const v of values) info.bases.push(v.text.replace(/<.*$/s, '').split('.').pop()!);
    }
    const saved = [this.cls, this.fnName] as const;
    this.cls = info;
    this.fnName = '';
    const members = named(field(n, 'body')!);
    for (const m of members) {
      if (m.type !== 'public_field_definition' && m.type !== 'field_definition') continue;
      const id = field(m, 'name') ?? field(m, 'property');
      const value = field(m, 'value');
      if (!id || (value && FUNC_EXPR.has(value.type))) continue;
      const t = this.typeFromAnnotation(field(m, 'type'));
      this.classField(info, id.text, id, t.typeName ?? this.typeOfValue(value), t.type);
    }
    let decos: string[] = [];
    for (const m of members) {
      if (m.type === 'decorator') { decos.push(m.text.slice(1)); continue; }
      if (m.type === 'method_definition') this.functionDecl(m, field(m, 'name')!.text, decos);
      else if (m.type === 'public_field_definition' || m.type === 'field_definition') {
        const value = field(m, 'value');
        const id = field(m, 'name') ?? field(m, 'property');
        if (value && id && FUNC_EXPR.has(value.type)) this.functionDecl(value, id.text);
      }
      decos = [];
    }
    [this.cls, this.fnName] = saved;
  }

  run(root: Node): void {
    this.ctx.fn = this.moduleId;
    this.facts.flows[this.moduleId] = named(root).flatMap((n) => this.stmt(n));
    this.finishModule(root);
  }
}

export function extractJs(file: string, source: string, grammar: Grammar): FileFacts {
  const facts = emptyFacts(file, grammar === 'javascript' ? 'js' : 'ts');
  const tree = parse(grammar, source);
  try {
    new JsExtractor(facts).run(tree.rootNode);
    if (tree.rootNode.hasError) facts.warnings.push(`${file}: 解析できない構文があります(該当部分は図から漏れる可能性があります)`);
  } finally {
    tree.delete();
  }
  return facts;
}
