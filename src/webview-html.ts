/** webview の HTML(拡張本体とブラウザ試験で共用) */
export function webviewHtml(scriptUri: string, nonce: string): string {
  return `<!DOCTYPE html>
<html lang="ja">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; padding: 0; height: 100%; }
  body { display: flex; flex-direction: column; font-family: var(--vscode-font-family, sans-serif); font-size: 12px; }
  header { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; padding: 4px 8px; border-bottom: 1px solid var(--vscode-panel-border, #ccc); }
  header .sep { width: 1px; align-self: stretch; background: var(--vscode-panel-border, #ccc); }
  button, select, input { font: inherit; }
  button { cursor: pointer; }
  #info { padding: 0 8px; max-height: 80px; overflow: auto; }
  #info p { margin: 2px 0; }
  #view { flex: 1; overflow: hidden; background: #fff; cursor: grab; position: relative; }
  #view.drag { cursor: grabbing; }
  #canvas { transform-origin: 0 0; position: absolute; left: 0; top: 0; }
  #canvas [data-open] { cursor: pointer; }
</style>
</head>
<body>
<header>
  <button id="zoomIn" title="拡大">＋</button><button id="zoomOut" title="縮小">－</button><button id="zoomFit">全体</button>
  <span class="sep"></span>
  <label>深さ <input id="depth" type="number" min="1" max="20" style="width:4em"></label>
  <label>方向 <select id="direction"><option value="LR">横</option><option value="TD">縦</option></select></label>
  <label>参加者 <select id="participants"><option value="function">関数</option><option value="file">ファイル</option></select></label>
  <span class="sep"></span>
  <button id="savePng">PNG 保存</button>
  <label>倍率 <select id="scale"><option value="1">1</option><option value="2" selected>2</option><option value="4">4</option></select></label>
  <label>背景 <select id="background"><option value="white">白</option><option value="transparent">透過</option></select></label>
  <button id="saveSvg">SVG 保存</button><button id="saveMmd">Mermaid 保存</button><button id="saveMd">Markdown 保存</button>
  <button id="copyImage">画像をコピー</button><button id="copyMermaid">Mermaid をコピー</button>
</header>
<div id="info"></div>
<div id="view"><div id="canvas"></div></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
