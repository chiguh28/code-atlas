/** C 1,000 ファイル(約20万行)を生成して解析時間を測る */
import { mkdirSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { initParser } from '../src/core/parser';
import { Project } from '../src/core/project';
import { buildDiagram } from '../src/core/diagrams';
import { buildReport } from '../src/core/report';

const FILES = 1000, FUNCS = 8;
const dir = mkdtempSync(path.join(tmpdir(), 'code-atlas-perf-'));
let lines = 0;
const write = (name: string, text: string) => { lines += text.split('\n').length; writeFileSync(path.join(dir, name), text); };

write('common.h', 'typedef struct { int value; int *ref; void (*cb)(int); } item_t;\nextern item_t g_items[16];\nextern int g_counter;\n');
write('common.c', '#include "common.h"\nitem_t g_items[16];\nint g_counter;\n');
for (let i = 0; i < FILES; i++) {
  const d = `mod${Math.floor(i / 50)}`;
  mkdirSync(path.join(dir, d), { recursive: true });
  const body = [`#include "common.h"`, `static int s_state_${i};`, `int g_value_${i};`, `static void handler_${i}(int x) { g_counter += x; }`, ''];
  for (let f = 0; f < FUNCS; f++) {
    body.push(
      `void func_${i}_${f}(int *out, int n)`, '{', '    int local = n;', `    int *p = &g_value_${i};`, `    item_t *it = &g_items[n & 15];`,
      `    it->ref = p;`, `    it->cb = handler_${i};`, '    for (int k = 0; k < n; k++) {', '        if (k & 1) {', '            local += *p;', '        } else {', '            *out = local;', '        }', '    }',
      `    switch (s_state_${i}) {`, `    case 0: s_state_${i} = 1; break;`, `    default: s_state_${i} = 0; break;`, '    }',
      f + 1 < FUNCS ? `    func_${i}_${f + 1}(p, local);` : `    func_${(i + 1) % FILES}_0(out, local);`,
      '    it->cb(local);', '    g_counter++;', '}', '',
    );
  }
  write(`${d}/file${i}.c`, body.join('\n'));
}
write('main.c', '#include "common.h"\nint main(void) { int x; func_0_0(&x, 1); return 0; }\n');

const sec = (t: number) => `${((performance.now() - t) / 1000).toFixed(2)} 秒`;
(async () => {
  await initParser(path.resolve(__dirname, '../dist/wasm'));
  const project = new Project([{ name: 'perf', path: dir }], { exclude: [], maxFileSizeKB: 1024 });
  let t = performance.now();
  const m = await project.scan();
  console.log(`ファイル ${m.files.length} / 行 ${lines} / 関数 ${Object.keys(m.functions).length} / 呼び出し ${m.calls.length} / アクセス ${m.accesses.length}`);
  console.log(`初回解析(走査・抽出・リンク・ポインタ解析): ${sec(t)}`);
  t = performance.now();
  await project.update([path.join(dir, 'mod0/file0.c')]);
  console.log(`1ファイル更新(再抽出 + 再リンク): ${sec(t)}`);
  const id = (o: Record<string, { name: string; id: string }>, n: string) => Object.values(o).find((x) => x.name === n)!.id;
  t = performance.now();
  structuredClone(m);
  console.log(`worker → 拡張本体への受け渡し(複製): ${sec(t)}`);
  for (const [label, kind, target] of [
    ['呼び出しグラフ', 'callBoth', { functionId: id(m.functions, 'func_0_0') }],
    ['読み書き図 g_counter', 'access', { variableId: id(m.variables, 'g_counter') }],
    ['ポインタ参照図 g_value_0', 'pointer', { variableId: id(m.variables, 'g_value_0') }],
    ['シーケンス図', 'sequence', { functionId: id(m.functions, 'main') }],
    ['タイミング g_value_0(変数)', 'timing', { variableId: id(m.variables, 'g_value_0') }],
    ['タイミング g_counter(9,000 か所で書く変数)', 'timing', { variableId: id(m.variables, 'g_counter') }],
  ] as const) {
    t = performance.now();
    buildDiagram(m, kind, target);
    console.log(`${label}: ${sec(t)}`);
  }
  t = performance.now();
  const r = buildReport(m);
  console.log(`設計資料の内容生成(図 ${r.diagrams.length} 枚, 画像化を除く): ${sec(t)}`);
  console.log(`メモリ(RSS): ${Math.round(process.memoryUsage().rss / 1048576)} MB`);
  console.log(`生成先: ${dir}`);
})();
