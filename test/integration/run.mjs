// インストール済みの VS Code を、専用のユーザーデータ/拡張フォルダで起動して試験する(ダウンロードも拡張のインストールもしない)
import { runTests } from '@vscode/test-electron';
import { cpSync, existsSync, mkdirSync } from 'node:fs';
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

await runTests({
  vscodeExecutablePath: exe,
  // ATLAS_EXT で、展開した .vsix の中身を試験できる
  extensionDevelopmentPath: process.env.ATLAS_EXT ?? root,
  extensionTestsPath: path.join(root, 'test/integration/suite.cjs'),
  extensionTestsEnv: { ATLAS_EXPORT: path.join(run, 'export') },
  launchArgs: [workspace, '--user-data-dir', path.join(run, 'user'), '--extensions-dir', path.join(run, 'ext'), '--disable-extensions', '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes'],
});
console.log(`作業フォルダ: ${run}`);
