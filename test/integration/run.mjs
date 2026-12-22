// インストール済みの VS Code を、専用のユーザーデータ/拡張フォルダで起動して試験する(ダウンロードも拡張のインストールもしない)
import { runTests } from '@vscode/test-electron';
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const exe = process.env.VSCODE_EXE
  ?? [path.join(process.env.LOCALAPPDATA ?? '', 'Programs/Microsoft VS Code/Code.exe'), 'C:/Program Files/Microsoft VS Code/Code.exe'].find(existsSync);
const run = path.join(tmpdir(), `code-atlas-it-${process.pid}-${Date.now()}`);
const workspace = path.join(run, 'ws');
mkdirSync(workspace, { recursive: true });
cpSync(path.join(root, 'test/fixtures/c'), workspace, { recursive: true });
delete process.env.ELECTRON_RUN_AS_NODE;

// 2フォルダのワークスペース(どちらにも main.c がある)
const multi = path.join(run, 'multi');
for (const [dir, body] of [['alpha', 'void alpha_only(void) { }\n\nvoid alpha_main(void) { alpha_only(); }\n'], ['beta', 'void beta_only(void) { }\n\nvoid beta_main(void) { beta_only(); }\n']]) {
  mkdirSync(path.join(multi, dir), { recursive: true });
  writeFileSync(path.join(multi, dir, 'main.c'), body);
}
const workspaceFile = path.join(multi, 'two.code-workspace');
writeFileSync(workspaceFile, JSON.stringify({ folders: [{ path: 'alpha' }, { path: 'beta' }] }));

const launch = (suite, open, profile) => runTests({
  vscodeExecutablePath: exe,
  // ATLAS_EXT で、展開した .vsix の中身を試験できる
  extensionDevelopmentPath: process.env.ATLAS_EXT ?? root,
  extensionTestsPath: path.join(root, 'test/integration', suite),
  extensionTestsEnv: { ATLAS_EXPORT: path.join(run, 'export') },
  launchArgs: [open, '--user-data-dir', path.join(run, profile), '--extensions-dir', path.join(run, 'ext'), '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
});
await launch('suite.cjs', workspace, 'user');
await launch('suite-multi.cjs', workspaceFile, 'user-multi');
console.log(`作業フォルダ: ${run}`);
