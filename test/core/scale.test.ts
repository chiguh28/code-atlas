import { describe, expect, it } from 'vitest';
import { fromSources, fnId } from './helpers';
import { buildDiagram } from '../../src/core/diagrams';

describe('大きな入力', () => {
  it('50 段を超える引数の受け渡しも最後まで届く', async () => {
    const n = 300;
    const src = ['int g;'];
    for (let i = n; i >= 0; i--) src.push(`static void f${i}(int *p) { ${i === n ? '*p = 1;' : `f${i + 1}(p);`} }`);
    src.push('void start(void) { f0(&g); }');
    const m = await fromSources({ 'chain.c': src.join('\n') });
    const w = m.accesses.filter((a) => a.variableId === 'chain.c#g' && a.via === 'pointer');
    expect(w.map((a) => [a.functionId, a.kind, a.certainty])).toEqual([[fnId(m, `f${n}`), 'write', 'certain']]);
    expect(w[0].pointerPath!.length).toBeLessThanOrEqual(40);
    expect(m.warnings.join('\n')).not.toContain('反復上限');
  });
  it('指し先が多すぎるときは、省略したことを未解決として残し警告する', async () => {
    const n = 200;
    const src: string[] = ['int *g_table[8];', 'void (*g_cb[8])(void);'];
    for (let i = 0; i < n; i++) src.push(`int v${i}; static void h${i}(void) {} void reg${i}(void) { g_table[0] = &v${i}; g_cb[0] = h${i}; }`);
    src.push('void use(void) { *g_table[1] = 5; g_cb[1](); }');
    const m = await fromSources({ 'big.c': src.join('\n') });
    const mine = m.accesses.filter((a) => a.functionId === fnId(m, 'use') && a.via === 'pointer' && a.kind === 'write');
    expect(mine.filter((a) => a.certainty === 'possible')).toHaveLength(64);
    expect(mine.filter((a) => a.certainty === 'unresolved')).toHaveLength(1);
    const calls = m.calls.filter((c) => c.callerId === fnId(m, 'use'));
    expect(calls.filter((c) => c.calleeId)).toHaveLength(64);
    expect(calls.filter((c) => !c.calleeId).map((c) => c.certainty)).toEqual(['unresolved']);
    expect(m.warnings.join('\n')).toMatch(/候補が 64 件を超え/);
    expect(buildDiagram(m, 'access', { variableId: 'big.c#v199' }).mermaid).toContain('未解決');
  });
});
