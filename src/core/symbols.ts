/** ファイル間の名前解決(SPEC §4.1: 同スコープ → 同ファイル → import/include 先 → 全体で一意) */
import type { ClassInfo, FileFacts, FunctionInfo, VariableInfo, Lang } from './model';

export interface Resolved<T> { items: T[]; certainty: 'certain' | 'possible' }
type Sym = { name: string; file: string };

const family = (l: Lang) => (l === 'ts' ? 'js' : l);
const dirOf = (f: string) => f.slice(0, f.lastIndexOf('/') + 1);
export function normalizePath(p: string): string {
  const out: string[] = [];
  for (const s of p.split('/')) {
    if (s === '..') out.pop();
    else if (s && s !== '.') out.push(s);
  }
  return out.join('/');
}

export class Symbols {
  private files = new Map<string, FileFacts>();
  private baseNames = new Map<string, string[]>();
  private fnByName = new Map<string, FunctionInfo[]>();
  private varByName = new Map<string, VariableInfo[]>();
  private classByName = new Map<string, ClassInfo[]>();
  private reach = new Map<string, Set<string>>();

  constructor(facts: FileFacts[]) {
    for (const f of facts) {
      this.files.set(f.file, f);
      const base = f.file.split('/').pop()!;
      this.push(this.baseNames, base, f.file);
      for (const fn of f.functions) if (!fn.className && !fn.isModule && fn.id.slice(f.file.length + 1).split('@')[0] === fn.name) this.push(this.fnByName, fn.name, fn);
      for (const v of f.variables) if (!v.isExtern && (v.scope === 'global' || v.scope === 'fileStatic' || v.scope === 'register')) this.push(this.varByName, v.name, v);
      for (const c of f.classes) this.push(this.classByName, c.name, c);
    }
  }
  private push<T>(m: Map<string, T[]>, k: string, v: T): void {
    const a = m.get(k);
    if (a) a.push(v);
    else m.set(k, [v]);
  }
  facts(file: string): FileFacts | undefined { return this.files.get(file); }

  /** import 文の指すファイル */
  moduleFiles(from: string, module: string): string[] {
    const f = this.files.get(from)!;
    const dir = dirOf(from);
    const has = (p: string) => this.files.has(p);
    if (f.lang === 'c') {
      const rel = normalizePath(dir + module);
      if (has(rel)) return [rel];
      const base = module.split('/').pop()!;
      return (this.baseNames.get(base) ?? []).filter((p) => p === module || p.endsWith('/' + module) || module.endsWith(base));
    }
    if (f.lang === 'python') {
      const dots = /^\.*/.exec(module)![0].length;
      const rest = module.slice(dots).replace(/\./g, '/');
      let base = dir;
      for (let i = 1; i < dots; i++) base = dirOf(base.replace(/\/$/, ''));
      const cands = (p: string) => (rest ? [`${p}${rest}.py`, `${p}${rest}/__init__.py`] : [`${p}__init__.py`]);
      const direct = cands(base).map(normalizePath).filter(has);
      if (direct.length || dots) return direct.slice(0, 1);
      for (const c of cands('').map(normalizePath)) {
        const hit = [...this.files.keys()].filter((p) => p === c || p.endsWith('/' + c));
        if (hit.length) return hit;
      }
      return [];
    }
    if (!module.startsWith('.')) return [];
    const p = normalizePath(dir + module);
    const stem = p.replace(/\.(m|c)?jsx?$/, '');
    const exts = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
    const hit = [p, ...exts.map((e) => stem + e), ...exts.map((e) => `${p}/index${e}`)].find(has);
    return hit ? [hit] : [];
  }

  /** include/import でたどれるファイル(C は推移的で、同名の .c も含める) */
  reachable(from: string): Set<string> {
    let s = this.reach.get(from);
    if (s) return s;
    s = new Set();
    this.reach.set(from, s);
    const f = this.files.get(from);
    if (!f) return s;
    const queue = [from];
    while (queue.length) {
      const cur = queue.pop()!;
      for (const im of this.files.get(cur)!.imports) {
        for (const t of this.moduleFiles(cur, im.module)) {
          if (t === from || s.has(t)) continue;
          s.add(t);
          if (f.lang === 'c') {
            queue.push(t);
            const impl = t.replace(/\.h$/i, '.c');
            if (impl !== from && this.files.has(impl)) s.add(impl);
          }
        }
      }
    }
    return s;
  }

  private lookup<T extends Sym>(from: string, all: T[] | undefined, isStatic: (t: T) => boolean): Resolved<T> {
    const lang = family(this.files.get(from)!.lang);
    const list = (all ?? []).filter((t) => family(this.files.get(t.file)!.lang) === lang);
    const done = (items: T[]): Resolved<T> => ({ items, certainty: items.length === 1 ? 'certain' : 'possible' });
    const same = list.filter((t) => t.file === from);
    if (same.length) return done(same);
    const visible = list.filter((t) => !isStatic(t));
    const reach = this.reachable(from);
    const imported = visible.filter((t) => reach.has(t.file));
    if (imported.length) return done(imported);
    const r = done(visible);
    if (lang !== 'c') r.certainty = 'possible';
    return r;
  }

  private imported<T extends Sym>(from: string, name: string, pick: (file: string, name: string) => T[]): T[] | undefined {
    const f = this.files.get(from)!;
    if (f.lang === 'c') return undefined;
    for (const im of f.imports) {
      const n = im.names.find((x) => x.local === name && x.imported !== '*');
      if (!n) continue;
      const out: T[] = [];
      for (const t of this.moduleFiles(from, im.module)) {
        const hit = pick(t, this.exportedName(t, n.imported));
        out.push(...(hit.length ? hit : n.imported === 'default' ? pick(t, name) : []));
      }
      return out;
    }
    return undefined;
  }

  /** 公開名が指す、そのファイル内の名前 */
  exportedName(file: string, name: string): string {
    return this.files.get(file)?.exportAs?.[name] ?? name;
  }

  functions(from: string, name: string): Resolved<FunctionInfo> {
    const viaImport = this.imported(from, name, (file, n) => (this.fnByName.get(n) ?? []).filter((x) => x.file === file));
    if (viaImport) return { items: viaImport, certainty: viaImport.length === 1 ? 'certain' : 'possible' };
    return this.lookup(from, this.fnByName.get(name), (t) => t.isStatic && this.files.get(t.file)!.lang === 'c');
  }
  variables(from: string, name: string): Resolved<VariableInfo> {
    const viaImport = this.imported(from, name, (file, n) => (this.varByName.get(n) ?? []).filter((x) => x.file === file));
    if (viaImport) return { items: viaImport, certainty: viaImport.length === 1 ? 'certain' : 'possible' };
    const f = this.files.get(from)!;
    // Python/JS は import していない他ファイルのモジュール変数を参照できない
    const all = f.lang === 'c' ? this.varByName.get(name) : this.varByName.get(name)?.filter((v) => v.file === from);
    return this.lookup(from, all, (t) => t.scope === 'fileStatic');
  }
  classes(from: string, name: string): ClassInfo | undefined {
    const viaImport = this.imported(from, name, (file, n) => (this.classByName.get(n) ?? []).filter((x) => x.file === file));
    if (viaImport) return viaImport[0];
    return this.lookup(from, this.classByName.get(name), () => false).items[0];
  }
  /** モジュールを指すローカル名(import x / * as x / require) */
  moduleAlias(from: string, name: string): string[] | undefined {
    for (const im of this.files.get(from)!.imports) {
      const n = im.names.find((x) => x.local === name);
      if (!n) continue;
      if (n.imported === '*') return this.moduleFiles(from, im.module);
      const sub = this.moduleFiles(from, im.module.endsWith('.') ? im.module + n.imported : `${im.module}.${n.imported}`);
      if (this.files.get(from)!.lang === 'python' && sub.length) return sub;
    }
    return undefined;
  }
  isExternalImport(from: string, name: string): boolean {
    return this.files.get(from)!.imports.some((im) => im.names.some((n) => n.local === name) && !this.moduleFiles(from, im.module).length);
  }
}
