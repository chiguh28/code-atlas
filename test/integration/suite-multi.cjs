// 2フォルダのワークスペース: 同名ファイルの区別、行ジャンプ、Mermaid コピー
const assert = require('node:assert');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(what, check, ms = 60000) {
  const end = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > end) throw new Error(`時間切れ: ${what}`);
    await sleep(100);
  }
}

exports.run = async () => {
  const ext = vscode.extensions.getExtension('local.code-atlas');
  const api = await ext.activate();
  assert.strictEqual(vscode.workspace.workspaceFolders.length, 2);
  const model = await api.getModel();
  assert.deepStrictEqual([...model.files].sort(), ['alpha/main.c', 'beta/main.c']);
  console.log('OK 同名ファイルの区別');

  for (const name of ['alpha', 'beta']) {
    const before = api.lastRender();
    await api.showDiagram('callees', { functionId: `${name}/main.c#${name}_main` });
    await until('描画', () => api.lastRender() !== before && api.lastRender());
    assert.ok(api.lastRender().ok, api.lastRender().error);
    const diagram = api.currentDiagram();
    const node = Object.keys(diagram.nodes).find((n) => diagram.nodes[n].file === `${name}/main.c` && diagram.nodes[n].line === 2);
    assert.ok(node, 'main のノードがありません');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    // webview のクリックと同じメッセージを拡張側の受け口に渡す
    await api.receive({ type: 'open', node });
    const editor = vscode.window.activeTextEditor;
    assert.ok(editor, 'エディタが開いていません');
    assert.ok(editor.document.uri.fsPath.replace(/\\/g, '/').endsWith(`/${name}/main.c`), editor.document.uri.fsPath);
    assert.strictEqual(editor.selection.active.line, 2);
    console.log(`OK 行ジャンプ ${name}`);
  }

  // クリップボードは試験の前後で元の内容(テキスト)に戻す
  const original = await vscode.env.clipboard.readText();
  try {
    await vscode.env.clipboard.writeText('code-atlas-test');
    await api.showDiagram('callees', { functionId: 'alpha/main.c#alpha_main' });
    await api.receive({ type: 'copyMermaid' });
    const copied = await vscode.env.clipboard.readText();
    assert.strictEqual(copied.replace(/\r\n/g, '\n'), api.currentDiagram().mermaid);
    console.log('OK Mermaid コピー');
  } finally {
    await vscode.env.clipboard.writeText(original);
  }
};
