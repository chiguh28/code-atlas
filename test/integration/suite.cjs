const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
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
  assert.ok(ext, '拡張が見つかりません');
  const api = await ext.activate();
  const commands = await vscode.commands.getCommands(true);
  for (const c of ext.packageJSON.contributes.commands) assert.ok(commands.includes(c.command), `未登録: ${c.command}`);

  const root = vscode.workspace.workspaceFolders[0].uri;
  const editor = await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'main.c')));
  const put = (word) => {
    const text = editor.document.getText();
    const pos = editor.document.positionAt(text.indexOf(word));
    editor.selection = new vscode.Selection(pos, pos);
  };
  const rendered = async (name, run) => {
    const before = api.lastRender();
    await vscode.window.showTextDocument(editor.document, vscode.ViewColumn.One);
    await run();
    const r = await until(`${name} の描画`, () => api.lastRender() !== before && api.lastRender());
    assert.ok(r.ok, `${name}: ${r.error}`);
    console.log(`OK ${name}`);
  };
  const command = (id, word, ...args) => rendered(id, async () => { if (word) put(word); await vscode.commands.executeCommand(`codeAtlas.${id}`, ...args); });

  for (const id of ['callGraph', 'callees', 'callers', 'sequence', 'flowchart', 'timing', 'impact']) await command(id, 'state_step(void)');
  for (const id of ['variableAccess', 'pointer', 'state', 'timing', 'impact']) await command(id, 'g_state = ST_IDLE');
  for (const id of ['classDiagram', 'packageDiagram', 'componentDiagram']) await command(id, undefined, root);
  const webviews = vscode.window.tabGroups.all.flatMap((g) => g.tabs).filter((t) => t.input instanceof vscode.TabInputWebview);
  assert.strictEqual(webviews.length, 1, 'webview が1枚');

  const model = await api.getModel();
  assert.strictEqual(model.failures.length, 0);
  assert.ok(Object.keys(model.functions).length > 10);

  // 追加したファイルが反映される
  await vscode.workspace.fs.writeFile(vscode.Uri.joinPath(root, 'added.c'), Buffer.from('void added_function(void) { }\n'));
  await until('差分更新', async () => Object.values((await api.getModel()).functions).some((f) => f.name === 'added_function'));
  console.log('OK 差分更新');

  const dest = process.env.ATLAS_EXPORT;
  await api.exportAll(undefined, vscode.Uri.file(dest));
  const diagrams = fs.readdirSync(path.join(dest, 'diagrams'));
  const count = (e) => diagrams.filter((f) => f.endsWith(e)).length;
  assert.ok(count('.mmd') > 5);
  assert.strictEqual(count('.svg'), count('.mmd'), 'svg の数');
  assert.strictEqual(count('.png'), count('.mmd'), 'png の数');
  for (const f of diagrams) assert.ok(fs.statSync(path.join(dest, 'diagrams', f)).size > 40, `空: ${f}`);
  for (const f of ['README.md', 'functions.csv', 'globals.csv', 'design.md']) assert.ok(fs.statSync(path.join(dest, f)).size > 40, f);
  console.log(`OK 一括出力 (${count('.png')} 図)`);
};
