import * as esbuild from 'esbuild';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { bundledPackages, thirdPartyNotices } from './scripts/notices.mjs';

const require = createRequire(import.meta.url);
const pkgDir = (name) => join('node_modules', name);

mkdirSync('dist/wasm', { recursive: true });
const wasm = [
  ['web-tree-sitter', 'web-tree-sitter.wasm'],
  ['tree-sitter-c', 'tree-sitter-c.wasm'],
  ['tree-sitter-python', 'tree-sitter-python.wasm'],
  ['tree-sitter-javascript', 'tree-sitter-javascript.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-typescript.wasm'],
  ['tree-sitter-typescript', 'tree-sitter-tsx.wasm'],
];
for (const [pkg, file] of wasm) copyFileSync(join(pkgDir(pkg), file), join('dist/wasm', file));

const common = { bundle: true, sourcemap: false, logLevel: 'warning', legalComments: 'eof', metafile: true };
const node = {
  ...common, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'],
  // web-tree-sitter の ESM 版が import.meta.url を参照するため差し替える
  define: { 'import.meta.url': '__importMetaUrl' },
  banner: { js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
};
const results = await Promise.all([
  esbuild.build({ ...node, entryPoints: ['src/extension.ts'], outfile: 'dist/extension.js' }),
  esbuild.build({ ...node, entryPoints: ['src/worker.ts'], outfile: 'dist/worker.js' }),
  esbuild.build({ ...common, platform: 'browser', format: 'iife', target: 'es2022', minify: true, entryPoints: ['src/webview/main.ts'], outfile: 'dist/webview.js' }),
]);
// .vsix には dist/ が入る。wasm はコピーなので metafile に出ないぶんを足す
const bundled = [...bundledPackages(results.map((r) => r.metafile)), ...wasm.map(([pkg]) => pkg)];
writeFileSync('dist/THIRD_PARTY_NOTICES.txt', thirdPartyNotices(bundled));
