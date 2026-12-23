import { parse, type Node } from '../parser';
import type { ClassInfo, FieldInfo, FileFacts, Flow, PExpr, VariableInfo, AccessKind, FunctionInfo, Span, InnerCond } from '../model';
import { emptyFacts } from '../model';
import { Ctx, field, named, snippet, spanOf, union, walkTree, locOf } from './common';
import { preprocessC } from './c-preprocess';

export interface COptions { ignoreKeywords?: string[] }
const ALLOC = /^(malloc|calloc|realloc|pvPortMalloc|strdup|strndup|aligned_alloc|tx_byte_allocate|osMemoryPoolAlloc)$/;

interface Decl { name: string; nameNode: Node; wraps: ('pointer' | 'array' | 'function')[]; params?: Node; value?: Node; isVolatile: boolean }

/** 宣言子をたどり、識別子から外側への修飾の並びにする */
function declarator(n: Node): Decl | undefined {
  const wraps: Decl['wraps'] = [];
  let params: Node | undefined, value: Node | undefined, isVolatile = false;
  let cur: Node | null = n;
  while (cur) {
    if (cur.namedChildren.some((c) => c?.type === 'type_qualifier' && c.text === 'volatile')) isVolatile = true;
    switch (cur.type) {
      case 'identifier': case 'field_identifier': case 'type_identifier': case 'primitive_type':
        return { name: cur.text, nameNode: cur, wraps: wraps.reverse(), params, value, isVolatile };
      case 'init_declarator': value = field(cur, 'value') ?? undefined; cur = field(cur, 'declarator'); break;
      case 'pointer_declarator': wraps.push('pointer'); cur = field(cur, 'declarator'); break;
      case 'array_declarator': wraps.push('array'); cur = field(cur, 'declarator'); break;
      case 'function_declarator':
        wraps.push('function');
        params = field(cur, 'parameters') ?? undefined;
        cur = field(cur, 'declarator');
        break;
      default: cur = named(cur).find((c) => c.type !== 'type_qualifier' && c.type !== 'attribute_specifier' && c.type !== 'ms_call_modifier') ?? null;
    }
  }
  return undefined;
}

class CExtractor {
  private ctx: Ctx;
  private scopes: Map<string, string>[] = [];
  private fnName = '';
  private complexity = 1;
  constructor(private facts: FileFacts) { this.ctx = new Ctx(facts); }

  private lookup(name: string): string | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const id = this.scopes[i].get(name);
      if (id) return id;
    }
    return undefined;
  }

  // ---- 宣言 ----
  private typeInfo(typeNode: Node | null): { type: string; typeName?: string } {
    if (!typeNode) return { type: 'int' };
    if (/^(struct|union|enum)_specifier$/.test(typeNode.type)) {
      const name = field(typeNode, 'name')?.text;
      const body = field(typeNode, 'body');
      const tag = body ? this.record(typeNode, name) : name;
      return { type: `${typeNode.type.split('_')[0]} ${tag ?? ''}`.trim(), typeName: tag };
    }
    return { type: typeNode.text, typeName: typeNode.type === 'type_identifier' ? typeNode.text : undefined };
  }

  /** struct / union / enum の定義を ClassInfo にする */
  private record(n: Node, name?: string): string {
    const kind = n.type.split('_')[0] as ClassInfo['kind'];
    const tag = name ?? `anon@${n.startPosition.row + 1}`;
    const id = `${this.facts.file}#${tag}`;
    if (this.facts.classes.some((c) => c.id === id)) return tag;
    const info: ClassInfo = { id, name: tag, file: this.facts.file, loc: this.ctx.loc(n), kind, fields: [], methodIds: [], bases: [], uses: [] };
    this.facts.classes.push(info);
    const body = field(n, 'body')!;
    if (kind === 'enum') {
      for (const e of named(body)) {
        const en = field(e, 'name')?.text;
        if (en) { info.fields.push({ name: en }); this.facts.enumConstants.push(en); }
      }
      return tag;
    }
    walkTree(body, (f) => {
      if (f.type !== 'field_declaration') return true;
      const t = this.typeInfo(field(f, 'type'));
      let any = false;
      for (const d of f.childrenForFieldName('declarator')) {
        const dec = d && declarator(d);
        if (!dec) continue;
        any = true;
        const fi: FieldInfo = { name: dec.name, type: t.type, typeName: t.typeName, isPointer: dec.wraps.includes('pointer'), isArray: dec.wraps.includes('array') };
        info.fields.push(fi);
        if (t.typeName) info.uses.push(t.typeName);
      }
      // 無名 union / struct のメンバは外側の型のメンバにする
      const tn = field(f, 'type');
      if (!any && tn && t.typeName) {
        const inner = this.facts.classes.find((c) => c.name === t.typeName);
        if (inner) info.fields.push(...inner.fields);
      }
      return false;
    });
    return tag;
  }

  private typedef(n: Node): void {
    const tn = field(n, 'type');
    for (const d of n.childrenForFieldName('declarator')) {
      const dec = d && declarator(d);
      if (!dec) continue;
      const anonymous = tn && /^(struct|union|enum)_specifier$/.test(tn.type) && !field(tn, 'name') && field(tn, 'body');
      if (dec.wraps.includes('function')) this.facts.typeAliases[dec.name] = '<fnptr>';
      else if (dec.wraps.includes('pointer')) this.facts.typeAliases[dec.name] = '<ptr>' + (this.typeInfo(tn).typeName ?? '');
      else if (dec.wraps.includes('array')) this.facts.typeAliases[dec.name] = '<array>';
      else if (anonymous) this.record(tn!, dec.name);
      else {
        const t = this.typeInfo(tn);
        if (t.typeName && t.typeName !== dec.name) this.facts.typeAliases[dec.name] = t.typeName;
      }
    }
    if (tn && /^(struct|union|enum)_specifier$/.test(tn.type) && field(tn, 'body') && field(tn, 'name')) this.typeInfo(tn);
  }

  private declaration(n: Node): void {
    const storage = named(n).filter((c) => c.type === 'storage_class_specifier').map((c) => c.text);
    const isVolatile = named(n).some((c) => c.type === 'type_qualifier' && c.text === 'volatile');
    const isConst = named(n).some((c) => c.type === 'type_qualifier' && c.text === 'const');
    const t = this.typeInfo(field(n, 'type'));
    for (const d of n.childrenForFieldName('declarator')) {
      const dec = d && declarator(d);
      if (!dec) continue;
      if (dec.wraps[0] === 'function') continue; // プロトタイプ
      const local = !!this.ctx.fn;
      const isExtern = storage.includes('extern') && !dec.value;
      const name = dec.name;
      const loc = this.ctx.loc(dec.nameNode);
      let id: string;
      if (local && !isExtern) {
        id = this.ctx.uniqueId(`${this.facts.file}#${this.fnName}.${name}`, loc.line);
        this.scopes[this.scopes.length - 1].set(name, id);
      } else if (isExtern) {
        id = `${this.facts.file}#extern:${name}`;
      } else id = this.ctx.uniqueId(`${this.facts.file}#${name}`, loc.line);
      const v: VariableInfo = {
        id, name, file: this.facts.file, loc,
        scope: local && !isExtern ? 'local' : storage.includes('static') ? 'fileStatic' : 'global',
        type: t.type, typeName: t.typeName, isVolatile: isVolatile || dec.isVolatile, isConst,
        isPointer: dec.wraps.includes('pointer'), isArray: dec.wraps[0] === 'array', isExtern,
        ownerFunctionId: local && !isExtern ? this.ctx.fn : undefined,
        init: dec.value ? snippet(dec.value, 30) : undefined,
      };
      this.facts.variables.push(v);
      if (dec.value) {
        const lhs: PExpr = { k: 'var', name, id };
        const r = this.ctx.collect(() => this.expr(dec.value!, 'read'));
        this.ctx.stmtCalls.push(...r.calls);
        this.ctx.stmtInner.push(...(r.inner ?? []));
        this.ctx.access(lhs, 'write', dec.nameNode);
        this.ctx.assign(lhs, r.value, n, 'init');
        this.ctx.stmtAssigns.push({ target: name, value: snippet(dec.value, 40), at: spanOf(dec.nameNode), from: spanOf(dec.value) });
      }
    }
  }

  // ---- 式 ----
  private expr(n: Node | null, mode: AccessKind | 'none'): PExpr {
    if (!n) return { k: 'none' };
    const rec = (e: PExpr): PExpr => { if (mode !== 'none') this.ctx.access(e, mode, n); return e; };
    switch (n.type) {
      case 'identifier': return rec({ k: 'var', name: n.text, id: this.lookup(n.text), line: n.startPosition.row });
      case 'number_literal': return { k: 'int', text: n.text };
      case 'null': return { k: 'int', text: '0' };
      case 'string_literal': case 'char_literal': case 'concatenated_string': case 'true': case 'false': return { k: 'none' };
      case 'sizeof_expression': case 'offsetof_expression': case 'alignof_expression': case 'type_descriptor': case 'comment': return { k: 'none' };
      case 'parenthesized_expression': return this.expr(named(n)[0] ?? null, mode);
      case 'cast_expression': return this.expr(field(n, 'value'), mode);
      case 'pointer_expression': {
        const op = n.child(0)!.text;
        const arg = field(n, 'argument');
        if (op === '&') return { k: 'addr', e: this.expr(arg, 'address') };
        return rec({ k: 'deref', e: this.expr(arg, 'read') });
      }
      case 'field_expression': {
        const arrow = field(n, 'operator')?.text === '->';
        const name = field(n, 'field')?.text ?? '?';
        const base = this.expr(field(n, 'argument'), arrow ? 'read' : 'none');
        return rec({ k: 'member', e: arrow ? { k: 'deref', e: base } : base, name });
      }
      case 'subscript_expression': {
        const base = this.expr(field(n, 'argument'), 'none');
        this.expr(field(n, 'index') ?? named(n)[1] ?? null, 'read');
        return rec({ k: 'index', e: base });
      }
      case 'assignment_expression': {
        const op = field(n, 'operator')?.text ?? '=';
        const left = field(n, 'left')!, right = field(n, 'right')!;
        const rhs = this.expr(right, 'read');
        const lhs = this.expr(left, op === '=' ? 'write' : 'readwrite');
        if (op === '=') this.ctx.assign(lhs, rhs, n);
        this.ctx.stmtAssigns.push({ target: snippet(left, 40), value: op === '=' ? snippet(right, 40) : snippet(n, 40), at: spanOf(left), from: spanOf(right) });
        return lhs;
      }
      case 'update_expression': return this.expr(field(n, 'argument'), 'readwrite');
      case 'unary_expression': this.expr(field(n, 'argument'), 'read'); return { k: 'none' };
      case 'binary_expression': {
        const op = field(n, 'operator')?.text ?? '';
        if (op === '&&' || op === '||') { this.complexity++; this.ctx.innerCond(field(n, 'left'), field(n, 'right'), op === '&&'); }
        const l = this.expr(field(n, 'left'), 'read'), r = this.expr(field(n, 'right'), 'read');
        return op === '+' || op === '-' ? union(l, r) : { k: 'none' };
      }
      case 'conditional_expression': {
        this.complexity++;
        this.expr(field(n, 'condition'), 'read');
        this.ctx.innerCond(field(n, 'condition'), field(n, 'consequence'), true, true);
        this.ctx.innerCond(field(n, 'condition'), field(n, 'alternative'), false, true);
        return this.ctx.inContext('branch', () => union(this.expr(field(n, 'consequence'), 'read'), this.expr(field(n, 'alternative'), 'read')));
      }
      case 'comma_expression': this.expr(field(n, 'left'), 'read'); return this.expr(field(n, 'right'), 'read');
      case 'call_expression': return this.callExpr(n);
      case 'compound_literal_expression': return this.expr(field(n, 'value'), 'none');
      case 'initializer_list': return {
        k: 'list',
        items: named(n).map((item) => {
          if (item.type === 'initializer_pair') {
            const des = item.childrenForFieldName('designator').find((d) => d?.type === 'field_designator');
            return { field: des ? named(des)[0]?.text : undefined, value: this.expr(field(item, 'value'), 'read') };
          }
          return { value: this.expr(item, 'read') };
        }),
      };
      default: {
        for (const c of named(n)) this.expr(c, 'read');
        return { k: 'none' };
      }
    }
  }

  private callExpr(n: Node): PExpr {
    let f = field(n, 'function')!;
    while (f.type === 'parenthesized_expression' && named(f)[0]) f = named(f)[0];
    // (*fp)(x) は fp(x) と同じ
    while (f.type === 'pointer_expression' && f.child(0)!.text === '*') {
      f = field(f, 'argument')!;
      while (f.type === 'parenthesized_expression' && named(f)[0]) f = named(f)[0];
    }
    let callee: PExpr;
    if (f.type === 'identifier') {
      const id = this.lookup(f.text);
      callee = { k: 'var', name: f.text, id, line: f.startPosition.row };
      if (id) this.ctx.access(callee, 'read', f);
    } else callee = this.expr(f, 'read');
    const argsNode = field(n, 'arguments');
    const args = argsNode ? named(argsNode).map((a) => this.expr(a, 'read')) : [];
    const idx = this.ctx.call({ callee, name: snippet(f, 40), args, argAt: argsNode ? named(argsNode).map((a) => ({ at: spanOf(a) })) : [] }, n);
    if (f.type === 'identifier' && ALLOC.test(f.text)) return { k: 'heap', line: n.startPosition.row };
    return { k: 'call', call: idx };
  }

  // ---- 文 ----
  private flowOf(n: Node | null): Flow[] {
    if (!n) return [];
    this.scopes.push(new Map());
    try {
      return n.type === 'compound_statement' ? named(n).flatMap((s) => this.stmt(s)) : this.stmt(n);
    } finally {
      this.scopes.pop();
    }
  }

  private cond(n: Node | null): { text: string; calls: number[]; at?: Span; inner?: InnerCond[] } {
    const r = this.ctx.collect(() => this.expr(n, 'read'), n);
    return { text: snippet(n, 60).replace(/^\((.*)\)$/, '$1'), calls: r.calls, at: r.at, inner: r.inner };
  }

  private plain(n: Node, f: () => void): Flow[] {
    const r = this.ctx.collect(f, n);
    return [{ k: 'stmt', text: snippet(n), line: n.startPosition.row, calls: r.calls, at: r.at, inner: r.inner, assigns: r.assigns }];
  }

  private stmt(n: Node): Flow[] {
    const line = n.startPosition.row;
    switch (n.type) {
      case 'compound_statement': return this.flowOf(n);
      case 'comment': return [];
      case 'declaration': return this.plain(n, () => this.declaration(n));
      case 'type_definition': this.typedef(n); return [];
      case 'expression_statement': return named(n).length ? this.plain(n, () => this.expr(named(n)[0], 'none')) : [];
      case 'if_statement': {
        this.complexity++;
        const c = this.cond(field(n, 'condition'));
        const alt = field(n, 'alternative');
        return this.ctx.inContext('branch', () => [{
          k: 'if' as const, cond: c.text, line, calls: c.calls, at: c.at, inner: c.inner, then: this.flowOf(field(n, 'consequence')),
          else: alt ? this.flowOf(alt.type === 'else_clause' ? named(alt)[0] ?? null : alt) : [],
        }]);
      }
      case 'while_statement': case 'do_statement': {
        this.complexity++;
        return this.ctx.inContext('loop', () => {
          const c = this.cond(field(n, 'condition'));
          return [{ k: 'loop' as const, cond: c.text, line, calls: c.calls, at: c.at, inner: c.inner, body: this.flowOf(field(n, 'body')), doWhile: n.type === 'do_statement' }];
        });
      }
      case 'for_statement': {
        this.complexity++;
        this.scopes.push(new Map());
        try {
          const init = field(n, 'initializer');
          const pre = init ? this.plain(init, () => { if (init.type === 'declaration') this.declaration(init); else this.expr(init, 'none'); }) : [];
          return [...pre, ...this.ctx.inContext('loop', (): Flow[] => {
            const cond = field(n, 'condition');
            const c = this.cond(cond);
            const body = this.flowOf(field(n, 'body'));
            const upd = field(n, 'update');
            if (upd) body.push(...this.plain(upd, () => this.expr(upd, 'none')).map((s) => ({ ...s, update: true })));
            return [{ k: 'loop', cond: cond ? c.text : '無限ループ', line, calls: c.calls, at: c.at, inner: c.inner, body }];
          })];
        } finally {
          this.scopes.pop();
        }
      }
      case 'switch_statement': {
        const c = this.cond(field(n, 'condition'));
        const body = field(n, 'body');
        return this.ctx.inContext('branch', () => {
          const cases: { label: string; body: Flow[] }[] = [];
          let pending: string[] = [];
          this.scopes.push(new Map());
          for (const cs of body ? named(body) : []) {
            if (cs.type !== 'case_statement') { this.stmt(cs); continue; }
            const value = field(cs, 'value');
            if (value) { this.complexity++; this.expr(value, 'none'); }
            pending.push(value ? snippet(value, 30) : 'default');
            const stmts = named(cs).filter((s) => !value || s.id !== value.id);
            if (!stmts.length) continue;
            cases.push({ label: pending.join(' / '), body: stmts.flatMap((s) => this.stmt(s)) });
            pending = [];
          }
          if (pending.length) cases.push({ label: pending.join(' / '), body: [] });
          this.scopes.pop();
          return [{ k: 'switch' as const, subject: c.text, line, calls: c.calls, at: c.at, inner: c.inner, cases }];
        });
      }
      case 'return_statement': {
        const value = named(n)[0];
        const r = this.ctx.collect(() => {
          if (!value) return;
          const rhs = this.expr(value, 'read');
          this.ctx.assign({ k: 'var', name: '<ret>', id: `${this.ctx.fn}.<ret>` }, rhs, n, 'return');
        }, n);
        return [{ k: 'jump', type: 'return', text: snippet(n).replace(/;$/, ''), line, calls: r.calls, at: r.at, inner: r.inner }];
      }
      case 'break_statement': return [{ k: 'jump', type: 'break', text: 'break', line, calls: [] }];
      case 'continue_statement': return [{ k: 'jump', type: 'continue', text: 'continue', line, calls: [] }];
      case 'goto_statement': return [{ k: 'jump', type: 'goto', text: snippet(n).replace(/;$/, ''), line, calls: [] }];
      case 'labeled_statement': {
        const label = named(n)[0].text, [first, ...rest] = named(n).slice(1).flatMap((s) => this.stmt(s));
        return [first ? { ...first, label } : { k: 'stmt', text: `${label}:`, line, calls: [], assigns: [], label }, ...rest];
      }
      default: {
        // #if / #else の両側、および構文エラー回復ノード内の文を解析する
        if (/_statement$|^declaration$|^preproc_(if|ifdef|else|elif)|^ERROR$|^else_clause$/.test(n.type)) {
          return named(n).filter((c) => !/^(identifier|binary_expression|preproc_defined|number_literal)$/.test(c.type)).flatMap((c) => this.stmt(c));
        }
        if (/_expression$|^identifier$/.test(n.type)) return this.plain(n, () => this.expr(n, 'none'));
        return [];
      }
    }
  }

  private functionDef(n: Node): void {
    const d = field(n, 'declarator');
    let dec = d && declarator(d);
    if (!dec) return;
    const typeText = field(n, 'type')?.text ?? '';
    let name = dec.name;
    let entry: FunctionInfo['entry'];
    // ISR(TIMER1_vect) { ... } / TASK(main_task) { ... } は型名 ISR/TASK + 括弧付き宣言子として解析される
    if ((typeText === 'ISR' || typeText === 'TASK') && d!.type === 'parenthesized_declarator') {
      entry = { kind: typeText === 'ISR' ? 'isr' : 'task', label: `${typeText}(${name})` };
      if (typeText === 'ISR') name = `ISR_${name}`;
    } else if (typeText === 'TASK') entry = { kind: 'task', label: `TASK ${name}` };
    const id = this.ctx.uniqueId(`${this.facts.file}#${name}`, n.startPosition.row);
    const fn: FunctionInfo = {
      id, name, file: this.facts.file, loc: this.ctx.loc(n), params: [], entry,
      isStatic: named(n).some((c) => c.type === 'storage_class_specifier' && c.text === 'static'), complexity: 1,
    };
    this.facts.functions.push(fn);
    this.ctx.fn = id;
    this.fnName = name;
    this.complexity = 1;
    this.scopes = [new Map()];
    let index = 0;
    for (const p of dec.params ? named(dec.params) : []) {
      if (p.type !== 'parameter_declaration') continue;
      const pd = field(p, 'declarator');
      const info = pd && declarator(pd);
      const t = this.typeInfo(field(p, 'type'));
      if (!info) continue;
      const vid = this.ctx.uniqueId(`${this.facts.file}#${name}.${info.name}`, p.startPosition.row);
      this.scopes[0].set(info.name, vid);
      fn.params.push({ name: info.name, type: snippet(t.type + (info.wraps.includes('pointer') ? ' *' : '')) });
      this.facts.variables.push({
        id: vid, name: info.name, file: this.facts.file, loc: this.ctx.loc(info.nameNode), scope: 'param', type: t.type, typeName: t.typeName,
        isVolatile: info.isVolatile || named(p).some((c) => c.text === 'volatile'), isPointer: info.wraps.includes('pointer') || info.wraps.includes('array'),
        ownerFunctionId: id, paramIndex: index++,
      });
    }
    this.facts.flows[id] = this.flowOf(field(n, 'body'));
    fn.complexity = this.complexity;
    this.ctx.fn = '';
    this.scopes = [];
  }

  private macro(n: Node): void {
    const name = field(n, 'name')?.text;
    const value = (field(n, 'value')?.text ?? '').replace(/\\\r?\n/g, ' ').replace(/\/\*.*?\*\/|\/\/.*$/g, '').trim();
    if (!name) return;
    const file = this.facts.file;
    const loc = this.ctx.loc(field(n, 'name')!);
    if (n.type === 'preproc_function_def') {
      const id = this.ctx.uniqueId(`${file}#${name}`, loc.line);
      const params = named(field(n, 'parameters')!).map((p) => ({ name: p.text }));
      this.facts.functions.push({ id, name, file, loc, params, isStatic: false, complexity: 1, isMacro: true });
      this.facts.macros.push({ name, body: value, loc });
      return;
    }
    const base = { name, file, loc, isVolatile: false, isPointer: false, scope: 'register' as const };
    const addVar = (extra: Partial<VariableInfo>) => this.facts.variables.push({ id: this.ctx.uniqueId(`${file}#${name}`, loc.line), ...base, ...extra });
    const addr = /(0[xX][0-9a-fA-F]+[uUlL]*|\w+_BASE\w*)(\s*[+-]\s*\w+)*/.exec(value)?.[0];
    const deref = /^\(*\s*\*\s*\(*\s*\(\s*((?:volatile\s+|const\s+)*[\w\s]+?)\s*(\*+)\s*(?:volatile\s*)?\)/.exec(value);
    if (deref && addr) {
      addVar({ type: deref[1].trim(), isVolatile: /volatile|_t_reg|__IO/.test(value), fixedAddress: addr });
      return;
    }
    const ptr = /^\(*\s*\(\s*(?:volatile\s+)?(?:struct\s+)?(\w+)\s*\*\s*(?:volatile\s*)?\)/.exec(value);
    if (ptr && addr) {
      addVar({ type: ptr[1], typeName: ptr[1], isVolatile: true, fixedAddress: addr, isRegisterBase: true });
      return;
    }
    if (/^[A-Za-z_]\w*$/.test(value)) addVar({ scope: 'global', aliasOf: value });
  }

  private topLevel(n: Node): void {
    switch (n.type) {
      case 'function_definition': this.functionDef(n); break;
      case 'declaration': this.declaration(n); break;
      case 'type_definition': this.typedef(n); break;
      case 'struct_specifier': case 'union_specifier': case 'enum_specifier':
        if (field(n, 'body')) this.typeInfo(n);
        break;
      case 'preproc_include': {
        const p = field(n, 'path')?.text ?? '';
        if (p.startsWith('"')) this.facts.imports.push({ module: p.slice(1, -1), names: [], loc: this.ctx.loc(n) });
        break;
      }
      case 'preproc_def': case 'preproc_function_def': this.macro(n); break;
      case 'comment': break;
      default:
        // preproc_if / ifdef / linkage_specification / ERROR などの中身も見る
        for (const c of named(n)) this.topLevel(c);
    }
  }

  run(root: Node): void {
    for (const n of named(root)) this.topLevel(n);
    for (const v of this.facts.variables) if (v.typeName && this.facts.typeAliases[v.typeName]?.startsWith('<ptr>')) v.isPointer = true;
  }
}

export function extractC(file: string, source: string, opts: COptions = {}): FileFacts {
  const facts = emptyFacts(file, 'c');
  const pre = preprocessC(source, opts.ignoreKeywords);
  const tree = parse('c', pre.text);
  try {
    new CExtractor(facts).run(tree.rootNode);
    facts.warnings.push(...pre.warnings.map((w) => `${file}: ${w}`));
    facts.entries.push(...pre.isrNames.map((name) => ({ name, kind: 'isr' as const, label: `割り込み ${name}` })));
    for (const m of pre.code.matchAll(/\bCRE_TSK\s*\(\s*(\w+)\s*,\s*\{[^,{}]*,[^,{}]*,\s*&?\s*(\w+)/g)) facts.entries.push({ name: m[2], kind: 'task', label: `CRE_TSK ${m[1]}` });
    if (/^[ \t]*#[ \t]*if/m.test(source) && !/\.h$/i.test(file)) facts.warnings.push(`${file}: #if の両側を解析しています(ビルド構成は判定しません)`);
    if (tree.rootNode.hasError) {
      let line = -1;
      walkTree(tree.rootNode, (n) => { if (line < 0 && (n.type === 'ERROR' || n.isMissing)) line = locOf(file, n).line; return line < 0 && n.hasError; });
      facts.warnings.push(`${file}: ${line + 1}行目付近に解析できない構文があります(該当部分は図から漏れる可能性があります)`);
    }
  } finally {
    tree.delete();
  }
  return facts;
}
