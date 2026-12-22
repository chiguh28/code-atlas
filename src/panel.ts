/** 図を表示する webview の管理 */
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import type { FromWebview, ToWebview } from './protocol';
import { webviewHtml } from './webview-html';

export class DiagramPanel {
  private panel?: vscode.WebviewPanel;
  private ready?: Promise<void>;
  private listeners = new Set<(m: FromWebview) => void>();
  constructor(private extensionUri: vscode.Uri, private handler: (m: FromWebview) => void) {}

  get isOpen(): boolean { return !!this.panel; }

  /** 次に届く、条件に合うメッセージを待つ */
  onMessage(listener: (m: FromWebview) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private open(): Promise<void> {
    if (this.panel && this.ready) return this.ready;
    const dist = vscode.Uri.joinPath(this.extensionUri, 'dist');
    const panel = vscode.window.createWebviewPanel('codeAtlas', 'Code Atlas', { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [dist] });
    this.panel = panel;
    this.ready = new Promise((resolve) => {
      panel.webview.onDidReceiveMessage((m: FromWebview) => {
        if (m.type === 'ready') resolve();
        else this.handler(m);
        this.listeners.forEach((l) => l(m));
      });
    });
    panel.onDidDispose(() => { this.panel = undefined; this.ready = undefined; });
    panel.webview.html = webviewHtml(panel.webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js')).toString(), randomBytes(16).toString('base64'));
    return this.ready;
  }

  async post(msg: ToWebview, title?: string): Promise<void> {
    await this.open();
    if (title) this.panel!.title = title;
    this.panel!.reveal(undefined, true);
    await this.panel!.webview.postMessage(msg);
  }
  dispose(): void { this.panel?.dispose(); }
}
