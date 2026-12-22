/** C の独自拡張を同じ長さの空白に置き換える(行と列を保つ)。 */
export const DEFAULT_C_KEYWORDS = ['__interrupt', '__irq', '__far', '__near', '__huge', '__root', '__no_init', '__ramfunc', '__flash', '__sfr'];
const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'return', 'sizeof', '__attribute__', '__declspec', '__interrupt', '__irq', 'interrupt', 'vector', 'defined']);

const blank = (s: string) => s.replace(/[^\r\n]/g, ' ');

/**
 * コメントと、文字列・文字定数の中身を空白にする(長さと改行は保つ)。
 * キーワードや括弧を探すときはこちらを見る。
 */
function maskLiterals(text: string): string {
  return text.replace(/\/\/(?:\\\r?\n|[^\r\n])*|\/\*[\s\S]*?(?:\*\/|$)|(["'])((?:\\[\s\S]|(?!\1)[^\\\r\n])*)\1/g,
    (all: string, quote?: string, inner?: string) => (quote ? quote + blank(inner!) + quote : blank(all)));
}

const cut = (s: string, from: number, length: number) => s.slice(0, from) + blank(s.slice(from, from + length)) + s.slice(from + length);

interface Source { text: string; code: string }

/** `name(` の後ろの括弧が閉じる位置まで(改行は保つ)を空白にする。閉じていなければ残して unclosed に知らせる */
function blankCalls(src: Source, names: RegExp, seen: (index: number, body: string) => void, unclosed: (index: number, name: string) => void): void {
  const code = src.code;
  let m: RegExpExecArray | null;
  names.lastIndex = 0;
  while ((m = names.exec(code))) {
    let i = m.index + m[0].length;
    while (/\s/.test(code[i] ?? '')) i++;
    if (code[i] !== '(') continue;
    let depth = 0;
    for (; i < code.length; i++) {
      if (code[i] === '(') depth++;
      else if (code[i] === ')' && --depth === 0) break;
    }
    if (depth) { unclosed(m.index, m[0]); continue; }
    const length = i + 1 - m.index;
    seen(m.index, code.slice(m.index, i + 1));
    src.text = cut(src.text, m.index, length);
    src.code = cut(src.code, m.index, length);
    names.lastIndex = i + 1;
  }
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** text: パースする本文 / code: text からコメント・文字列の中身も除いたもの(検索用) */
export function preprocessC(source: string, extraKeywords: string[] = []): { text: string; code: string; isrNames: string[]; warnings: string[] } {
  const src: Source = { text: source, code: maskLiterals(source) };
  const markers: number[] = [];
  const warnings: string[] = [];
  blankCalls(src, /\b(__attribute__|__attribute|__declspec)\b/g, (i, body) => {
    if (/\b(interrupt|__interrupt__|signal)\b/.test(body)) markers.push(i);
  }, (i, name) => warnings.push(`${source.slice(0, i).split('\n').length}行目の ${name} の括弧が閉じていないため、そのまま解析します`));
  const erase = (re: RegExp, seen?: (word: string, offset: number) => void) => {
    for (const m of [...src.code.matchAll(re)]) {
      seen?.(m[1] ?? m[0], m.index!);
      src.text = cut(src.text, m.index!, m[0].length);
      src.code = cut(src.code, m.index!, m[0].length);
    }
  };
  const words = [...DEFAULT_C_KEYWORDS, ...extraKeywords].filter(Boolean).map(esc);
  erase(new RegExp(`(?<![\\w])(${words.join('|')})(?![\\w])(\\s*\\[[^\\]\\n]*\\])?`, 'g'), (word, offset) => {
    if (word === '__interrupt' || word === '__irq') markers.push(offset);
  });
  // IAR などの配置指定 `@ 0x1000` / `@ ".section"`
  erase(/@\s*(?:0[xX][0-9a-fA-F]+[uUlL]*|\d+|"[^"\n]*"|\([^)\n]*\))(?:\.\d+)?/g);
  const { text, code } = src;

  const isr = new Set<string>();
  const nameIn = (seg: string): string | undefined => {
    const clean = seg.replace(/^\s*#.*$/gm, '');
    for (const m of clean.matchAll(/([A-Za-z_]\w*)\s*\(/g)) if (!NOT_NAMES.has(m[1])) return m[1];
    return undefined;
  };
  const afterDecl = (from: number) => {
    const rest = code.slice(from).replace(/^\s*#.*$/gm, '');
    const end = rest.search(/[{;]/);
    return nameIn(rest.slice(0, end < 0 ? rest.length : end));
  };
  for (const i of markers) {
    let start = i - 1;
    while (start >= 0 && !';{}'.includes(code[start])) start--;
    const end = code.slice(i).search(/[{;]/);
    const name = nameIn(code.slice(start + 1, end < 0 ? code.length : i + end));
    if (name) isr.add(name);
  }
  for (const m of code.matchAll(/^[ \t]*#[ \t]*pragma[ \t]+(interrupt|INTERRUPT|vector)\b([^\n]*)$/gm)) {
    const arg = m[1] === 'vector' ? undefined : /^[ \t]*\(?[ \t]*([A-Za-z_]\w*)/.exec(m[2])?.[1];
    const name = arg ?? afterDecl(m.index! + m[0].length);
    if (name) isr.add(name);
  }
  return { text, code, isrNames: [...isr], warnings };
}
