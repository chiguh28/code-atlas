// scripts/perf.ts をまとめて実行する(要 npm run build: dist/wasm を使う)
import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';

await esbuild.build({
  entryPoints: ['scripts/perf.ts'], outfile: 'out/perf.js', bundle: true, platform: 'node', format: 'cjs', target: 'node20', logLevel: 'warning',
  define: { 'import.meta.url': '__importMetaUrl' }, banner: { js: "const __importMetaUrl = require('url').pathToFileURL(__filename).href;" },
});
execFileSync(process.execPath, ['out/perf.js'], { stdio: 'inherit' });
