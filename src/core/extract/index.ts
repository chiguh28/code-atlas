import { emptyFacts, type FileFacts } from '../model';
import type { Grammar } from './languages';
import { languageOf } from './languages';
import { extractC, type COptions } from './c';
import { extractPython } from './python';
import { extractJs } from './js';

export interface ExtractOptions { c?: COptions }
type Extractor = (file: string, source: string, grammar: Grammar, opts: ExtractOptions) => FileFacts;

/** 文法 → 抽出器。言語を足すときはここに1行足す。 */
const EXTRACTORS: Record<Grammar, Extractor> = {
  c: (f, s, _g, o) => extractC(f, s, o.c),
  python: (f, s) => extractPython(f, s),
  javascript: extractJs, typescript: extractJs, tsx: extractJs,
};

export function extractFile(file: string, source: string, opts: ExtractOptions = {}): FileFacts {
  const lang = languageOf(file);
  if (!lang) return emptyFacts(file, 'c');
  return EXTRACTORS[lang.grammar](file, source, lang.grammar, opts);
}
