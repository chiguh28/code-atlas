import * as path from 'node:path';
import { Parser, Language, type Node, type Tree } from 'web-tree-sitter';
import type { Grammar } from './extract/languages';

export type { Node, Tree };
let ready: Promise<void> | undefined;
let wasmDir = '';
const languages = new Map<Grammar, Language>();
const parsers = new Map<Grammar, Parser>();

/** wasm のある場所を指定して初期化する。テストでは node_modules から読む。 */
export async function initParser(dir?: string, grammars: Grammar[] = ['c', 'python', 'javascript', 'typescript', 'tsx']): Promise<void> {
  if (dir) wasmDir = dir;
  ready ??= Parser.init({ locateFile: (name: string) => wasmFile(name) });
  await ready;
  for (const g of grammars) {
    if (languages.has(g)) continue;
    languages.set(g, await Language.load(wasmFile(`tree-sitter-${g}.wasm`)));
  }
}

function wasmFile(name: string): string {
  if (wasmDir) return path.join(wasmDir, name);
  const nm = path.join(process.cwd(), 'node_modules');
  if (name === 'web-tree-sitter.wasm' || name === 'tree-sitter.wasm') return path.join(nm, 'web-tree-sitter', 'web-tree-sitter.wasm');
  const pkg = name.replace(/\.wasm$/, '').replace('tree-sitter-tsx', 'tree-sitter-typescript');
  return path.join(nm, pkg, name);
}

export function parse(grammar: Grammar, text: string): Tree {
  let parser = parsers.get(grammar);
  if (!parser) {
    const lang = languages.get(grammar);
    if (!lang) throw new Error(`文法が未読込です: ${grammar}`);
    parser = new Parser();
    parser.setLanguage(lang);
    parsers.set(grammar, parser);
  }
  const tree = parser.parse(text);
  if (!tree) throw new Error('パースに失敗しました');
  return tree;
}
