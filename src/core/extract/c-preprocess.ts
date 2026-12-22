/** C の独自拡張を同じ長さの空白に置き換える(行と列を保つ)。 */
export const DEFAULT_C_KEYWORDS = ['__interrupt', '__irq', '__far', '__near', '__huge', '__root', '__no_init', '__ramfunc', '__flash', '__sfr'];
const NOT_NAMES = new Set(['if', 'for', 'while', 'switch', 'return', 'sizeof', '__attribute__', '__declspec', '__interrupt', '__irq', 'interrupt', 'vector', 'defined']);

const blank = (s: string) => s.replace(/[^\r\n]/g, ' ');

/** `name(` の後ろの括弧が閉じる位置まで(改行は保つ)を空白にする */
function blankCalls(text: string, names: RegExp, seen: (index: number, body: string) => void): string {
  let out = text;
  let m: RegExpExecArray | null;
  names.lastIndex = 0;
  while ((m = names.exec(text))) {
    let i = m.index + m[0].length;
    while (/\s/.test(text[i] ?? '')) i++;
    if (text[i] !== '(') continue;
    let depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === '(') depth++;
      else if (text[i] === ')' && --depth === 0) break;
    }
    const body = text.slice(m.index, i + 1);
    seen(m.index, body);
    out = out.slice(0, m.index) + blank(body) + out.slice(m.index + body.length);
    names.lastIndex = m.index + body.length;
  }
  return out;
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function preprocessC(source: string, extraKeywords: string[] = []): { text: string; isrNames: string[] } {
  const markers: number[] = [];
  let text = blankCalls(source, /\b(__attribute__|__attribute|__declspec)\b/g, (i, body) => {
    if (/\b(interrupt|__interrupt__|signal)\b/.test(body)) markers.push(i);
  });
  const words = [...DEFAULT_C_KEYWORDS, ...extraKeywords].filter(Boolean).map(esc);
  const kw = new RegExp(`(?<![\\w])(${words.join('|')})(?![\\w])(\\s*\\[[^\\]\\n]*\\])?`, 'g');
  text = text.replace(kw, (all: string, word: string, _sub: string, offset: number) => {
    if (word === '__interrupt' || word === '__irq') markers.push(offset);
    return blank(all);
  });
  // IAR などの配置指定 `@ 0x1000` / `@ ".section"`
  text = text.replace(/@\s*(0[xX][0-9a-fA-F]+[uUlL]*|\d+|"[^"\n]*"|\([^)\n]*\))(\.\d+)?/g, (m) => blank(m));

  const isr = new Set<string>();
  const nameIn = (seg: string): string | undefined => {
    const clean = seg.replace(/^\s*#.*$/gm, '').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    for (const m of clean.matchAll(/([A-Za-z_]\w*)\s*\(/g)) if (!NOT_NAMES.has(m[1])) return m[1];
    return undefined;
  };
  const afterDecl = (from: number) => {
    const rest = text.slice(from).replace(/^\s*#.*$/gm, '');
    const end = rest.search(/[{;]/);
    return nameIn(rest.slice(0, end < 0 ? rest.length : end));
  };
  for (const i of markers) {
    let start = i - 1;
    while (start >= 0 && !';{}'.includes(text[start])) start--;
    const end = text.slice(i).search(/[{;]/);
    const name = nameIn(text.slice(start + 1, end < 0 ? text.length : i + end));
    if (name) isr.add(name);
  }
  for (const m of text.matchAll(/^[ \t]*#[ \t]*pragma[ \t]+(interrupt|INTERRUPT|vector)\b([^\n]*)$/gm)) {
    const arg = m[1] === 'vector' ? undefined : /^[ \t]*\(?[ \t]*([A-Za-z_]\w*)/.exec(m[2])?.[1];
    const name = arg ?? afterDecl(m.index! + m[0].length);
    if (name) isr.add(name);
  }
  return { text, isrNames: [...isr] };
}
