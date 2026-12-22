/** Mermaid 文字列を「辺の一覧」にする。余分な辺・欠けた辺を検出するために全体を比較する。 */
const NAMES: Record<string, string> = { amp: '&', quot: '"', lt: '<', gt: '>' };
const unescape = (s: string) => s.replace(/#(\d+);|#(amp|quot|lt|gt);/g, (_, n: string, w: string) => (n ? String.fromCharCode(Number(n)) : NAMES[w]));

/** フローチャート。同じ文言のノードは宣言順に ~2, ~3 を付ける */
export function flowEdges(mermaid: string): string[] {
  const names = new Map<string, string>(), used = new Map<string, number>(), out: string[] = [];
  for (const line of mermaid.split('\n')) {
    const node = /^\s*(n\d+)(?:\(\(|\(\[|\[\[|\[\(|\{\{|\[\/|\[|\(|\{|>)"(.*)"/.exec(line);
    if (node) {
      const text = unescape(node[2]);
      const k = (used.get(text) ?? 0) + 1;
      used.set(text, k);
      names.set(node[1], k > 1 ? `${text}~${k}` : text);
    }
  }
  for (const line of mermaid.split('\n')) {
    const e = /^\s*(n\d+) -\.?->(?:\|"(.*)"\|)? (n\d+)\s*$/.exec(line);
    if (e) out.push(`${names.get(e[1])} ${e[2] ? `-[${unescape(e[2])}]` : ''}-> ${names.get(e[3])}`);
  }
  return out.sort();
}

export function stateEdges(mermaid: string): string[] {
  const names = new Map<string, string>([['[*]', '[*]']]);
  for (const m of mermaid.matchAll(/state "(.*)" as (n\d+)/g)) names.set(m[2], m[1]);
  return [...mermaid.matchAll(/^\s*(\[\*\]|n\d+) --> (n\d+) : (.*)$/gm)].map((m) => `${names.get(m[1])} -> ${names.get(m[2])} : ${m[3]}`).sort();
}

/** シーケンス図の本文(参加者 id は表示名に置き換える) */
export function sequenceLines(mermaid: string): string[] {
  const names = new Map<string, string>();
  for (const m of mermaid.matchAll(/participant (n\d+) as (.*)/g)) names.set(m[1], m[2]);
  const body = mermaid.slice(mermaid.indexOf('sequenceDiagram')).split('\n').slice(1);
  return body.map((l) => l.trim()).filter((l) => l && !l.startsWith('participant '))
    .map((l) => l.replace(/\bn\d+\b/g, (id) => names.get(id) ?? id));
}
