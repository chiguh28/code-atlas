import type { Lang } from '../model';
/** 拡張子 → 言語と文法。言語を足すときはここに1行と extract/ の1ファイルを足す。 */
export type Grammar = 'c' | 'python' | 'javascript' | 'typescript' | 'tsx';
export const LANGUAGES: Record<string, { lang: Lang; grammar: Grammar }> = {
  '.c': { lang: 'c', grammar: 'c' }, '.h': { lang: 'c', grammar: 'c' },
  '.py': { lang: 'python', grammar: 'python' },
  '.js': { lang: 'js', grammar: 'javascript' }, '.jsx': { lang: 'js', grammar: 'javascript' },
  '.mjs': { lang: 'js', grammar: 'javascript' }, '.cjs': { lang: 'js', grammar: 'javascript' },
  '.ts': { lang: 'ts', grammar: 'typescript' }, '.mts': { lang: 'ts', grammar: 'typescript' },
  '.cts': { lang: 'ts', grammar: 'typescript' }, '.tsx': { lang: 'ts', grammar: 'tsx' },
};
export function languageOf(file: string): { lang: Lang; grammar: Grammar } | undefined {
  const m = /\.[^./\\]+$/.exec(file);
  return m ? LANGUAGES[m[0].toLowerCase()] : undefined;
}
