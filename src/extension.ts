import * as vscode from 'vscode';
import * as path from 'node:path';
import { Analyzer } from './analyzer';
import { DiagramPanel } from './panel';
import { buildDiagram, DIAGRAMS, placeName, type DiagramKind, type DiagramTarget } from './core/diagrams';
import { languageOf } from './core/extract/languages';
import { locate, type Located } from './core/locate';
import type { Diagram, Loc, ProjectModel } from './core/model';
import type { ProjectOptions } from './core/project';
import { buildReport } from './core/report';
import { isExcludedAbs, relName, type Root } from './core/scan';
import { ChangeQueue } from './core/queue';
import type { FromWebview } from './protocol';

interface Current { kind: DiagramKind; target: DiagramTarget; depth: number; direction: 'LR' | 'TD'; participants: 'function' | 'file'; diagram: Diagram }

/** 語の直前が `.` か `->`(スプレッドの `...` は除く) */
const isMember = (doc: vscode.TextDocument, range: vscode.Range): boolean =>
  /(->|(?<!\.\.)\.)\s*$/.test(doc.lineAt(range.start.line).text.slice(0, range.start.character));

class CodeAtlas implements vscode.Disposable {
  private analyzer: Analyzer;
  private panel: DiagramPanel;
  private output = vscode.window.createOutputChannel('Code Atlas');
  private model?: ProjectModel;
  private loading?: Promise<ProjectModel>;
  private current?: Current;
  private changes: ChangeQueue;
  private timer?: NodeJS.Timeout;
  private disposables: vscode.Disposable[] = [];
  private watching = false;
  lastRender?: { ok: boolean; error?: string };

  constructor(context: vscode.ExtensionContext) {
    this.analyzer = new Analyzer(path.join(context.extensionPath, 'dist'));
    this.changes = new ChangeQueue((paths) => this.apply(paths), () => !!this.model && this.analyzer.running);
    this.panel = new DiagramPanel(context.extensionUri, (m) => void this.onWebview(m));
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.disposables.forEach((d) => d.dispose());
    this.analyzer.dispose();
    this.panel.dispose();
    this.output.dispose();
  }

  // ---------------- 解析 ----------------
  private roots(): Root[] {
    const used = new Map<string, number>();
    return (vscode.workspace.workspaceFolders ?? []).filter((f) => f.uri.scheme === 'file').map((f) => {
      const n = (used.get(f.name) ?? 0) + 1;
      used.set(f.name, n);
      return { name: n > 1 ? `${f.name}(${n})` : f.name, path: f.uri.fsPath };
    });
  }
  private options(): ProjectOptions {
    const c = vscode.workspace.getConfiguration('codeAtlas');
    return {
      exclude: c.get<string[]>('exclude', []), maxFileSizeKB: c.get<number>('maxFileSizeKB', 1024),
      c: { ignoreKeywords: c.get<string[]>('c.ignoreKeywords', []) },
      isrPatterns: c.get<string[]>('c.isrPatterns', []), taskCreators: c.get<string[]>('c.taskCreators', []),
    };
  }

  async getModel(force = false): Promise<ProjectModel> {
    if (force) { this.model = undefined; this.loading = undefined; }
    if (this.model) return this.model;
    this.loading ??= Promise.resolve(vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Code Atlas: 解析中' }, async (progress) => {
      const roots = this.roots();
      if (!roots.length) throw new Error('フォルダを開いてから実行してください');
      this.watch();
      const started = Date.now();
      let last = 0;
      // これより前の変更は、読み直しに含まれる
      this.changes.clear();
      const model = await this.analyzer.scan(roots, this.options(), (done, total) => {
        progress.report({ message: `${done}/${total} ファイル`, increment: ((done - last) / total) * 100 });
        last = done;
      });
      this.log(model, `解析しました: ${model.files.length} ファイル / ${Object.keys(model.functions).length} 関数 / ${((Date.now() - started) / 1000).toFixed(1)} 秒`);
      return (this.model = model);
    })).finally(() => {
      this.loading = undefined;
      // 解析中に来た変更を続けて反映する
      setTimeout(() => void this.changes.drain(), 0);
    });
    return this.loading;
  }

  private log(model: ProjectModel, head: string): void {
    this.output.appendLine(`[${new Date().toLocaleTimeString()}] ${head}`);
    if (model.failures.length) {
      this.output.appendLine(`解析できなかった/スキップしたファイル: ${model.failures.length} 件`);
      for (const f of model.failures) this.output.appendLine(`  ${f.file}: ${f.reason}`);
    }
    if (model.warnings.length) {
      this.output.appendLine(`警告: ${model.warnings.length} 件`);
      for (const w of model.warnings.slice(0, 200)) this.output.appendLine(`  ${w}`);
      if (model.warnings.length > 200) this.output.appendLine(`  ほか ${model.warnings.length - 200} 件`);
    }
  }

  private watch(): void {
    if (this.watching) return;
    this.watching = true;
    const w = vscode.workspace.createFileSystemWatcher('**/*');
    // フォルダの追加・削除は拡張子がないので、追加と削除はすべて受ける(中身の判定は解析側)
    const touched = (uri: vscode.Uri, changedOnly = false) => {
      if (uri.scheme !== 'file' || (changedOnly && !languageOf(uri.fsPath))) return;
      if (isExcludedAbs(this.roots().map((r) => r.path), uri.fsPath)) return;
      this.changes.add(uri.fsPath);
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.changes.drain(), 700);
    };
    this.disposables.push(
      w, w.onDidChange((u) => touched(u, true)), w.onDidCreate((u) => touched(u)), w.onDidDelete((u) => touched(u)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reset()),
      vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('codeAtlas')) this.reset(); }),
    );
  }
  private reset(): void {
    this.model = undefined;
    this.loading = undefined;
  }
  private async apply(paths: string[]): Promise<void> {
    try {
      this.model = await this.analyzer.update(paths);
      this.log(this.model, `更新を反映しました: ${paths.length} 件`);
      if (this.panel.isOpen && this.current) await this.render(this.current);
    } catch (e) {
      this.output.appendLine(`更新に失敗しました: ${(e as Error).message}`);
    }
  }

  // ---------------- 対象の特定 ----------------
  private relative(uri: vscode.Uri): string | undefined {
    const roots = this.roots();
    const root = roots.filter((r) => { const rel = path.relative(r.path, uri.fsPath); return !rel.startsWith('..') && !path.isAbsolute(rel); })
      .sort((a, b) => b.path.length - a.path.length)[0];
    return root && relName(roots, root, uri.fsPath);
  }
  private absolute(file: string): vscode.Uri | undefined {
    const roots = this.roots();
    if (roots.length === 1) return vscode.Uri.file(path.join(roots[0].path, file));
    const [name, ...rest] = file.split('/');
    const root = roots.find((r) => r.name === name);
    return root && vscode.Uri.file(path.join(root.path, ...rest));
  }

  private async cursorTarget(): Promise<{ model: ProjectModel; located: Located } | undefined> {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return void vscode.window.showInformationMessage('Code Atlas: ソースを開いて、対象の名前にカーソルを置いてください');
    const range = editor.document.getWordRangeAtPosition(editor.selection.active, /[A-Za-z_$\u0080-\uFFFF][\w$\u0080-\uFFFF]*/);
    if (!range) return void vscode.window.showInformationMessage('Code Atlas: 関数名か変数名の上で実行してください');
    const model = await this.getModel();
    const file = this.relative(editor.document.uri);
    if (!file) return void vscode.window.showInformationMessage('Code Atlas: ワークスペースの外のファイルは解析対象外です');
    if (editor.document.isDirty) void vscode.window.showInformationMessage('Code Atlas: 保存していない変更は図に反映されません');
    const located = locate(model, file, range.start.line, editor.document.getText(range), isMember(editor.document, range));
    if (located.reason) return void vscode.window.showInformationMessage(`Code Atlas: ${located.reason}`);
    return { model, located };
  }

  async fromCursor(kind: DiagramKind): Promise<void> {
    const t = await this.cursorTarget();
    if (!t) return;
    const d = DIAGRAMS.find((x) => x.kind === kind)!;
    if (d.needs === 'function' && !t.located.functionId) return void vscode.window.showInformationMessage(`Code Atlas: ${d.label}は関数が対象です(これは変数です)`);
    if (d.needs === 'variable' && !t.located.variableId) return void vscode.window.showInformationMessage(`Code Atlas: ${d.label}は変数が対象です(これは関数です)`);
    await this.showDiagram(kind, { functionId: t.located.functionId, variableId: t.located.variableId });
  }

  async pick(): Promise<void> {
    const model = await this.getModel();
    let located: Located = {};
    const editor = vscode.window.activeTextEditor;
    const range = editor?.document.getWordRangeAtPosition(editor.selection.active);
    const file = editor && this.relative(editor.document.uri);
    if (editor && range && file) located = locate(model, file, range.start.line, editor.document.getText(range), isMember(editor.document, range));
    const usable = DIAGRAMS.filter((d) => d.needs === 'scope' || (d.needs === 'function' && located.functionId) || (d.needs === 'variable' && located.variableId) || (d.needs === 'any' && (located.functionId || located.variableId)));
    const name = located.functionId ? model.functions[located.functionId].name : located.variableId ? placeName(model, located.variableId) : undefined;
    const picked = await vscode.window.showQuickPick(usable.map((d) => ({ label: d.label, description: d.needs === 'scope' ? 'ワークスペース全体' : name, kind_: d.kind, needs: d.needs })),
      { placeHolder: name ? `図を選んでください(対象: ${name})` : '図を選んでください(関数・変数の図は、名前にカーソルを置くと選べます)' });
    if (picked) await this.showDiagram(picked.kind_, picked.needs === 'scope' ? {} : { functionId: located.functionId, variableId: located.variableId });
  }

  private scopeOf(uri: vscode.Uri | undefined): string | undefined {
    if (!uri) return undefined;
    const rel = this.relative(uri);
    return rel || undefined;
  }
  async forScope(kind: DiagramKind, uri?: vscode.Uri): Promise<void> {
    await this.getModel();
    await this.showDiagram(kind, { scope: this.scopeOf(uri) });
  }

  // ---------------- 表示 ----------------
  async showDiagram(kind: DiagramKind, target: DiagramTarget): Promise<void> {
    const c = vscode.workspace.getConfiguration('codeAtlas');
    await this.render({ kind, target, depth: c.get<number>('maxDepth', 4), direction: 'LR', participants: 'function' });
  }

  private async render(next: Omit<Current, 'diagram'>): Promise<void> {
    const model = await this.getModel();
    const gone = (next.target.functionId && !model.functions[next.target.functionId]) || (next.target.variableId && !model.variables[next.target.variableId]);
    if (gone) return void this.output.appendLine('表示中の図の対象が見つからなくなったため、更新しませんでした');
    const diagram = buildDiagram(model, next.kind, next.target, {
      maxDepth: next.depth, maxNodes: vscode.workspace.getConfiguration('codeAtlas').get<number>('maxNodes', 150),
      direction: next.direction, participants: next.participants,
    });
    this.current = { ...next, diagram };
    await this.panel.post({ type: 'show', state: { diagram, depth: next.depth, direction: next.direction, participants: next.participants } }, diagram.title);
  }

  async open(loc: Loc): Promise<void> {
    const uri = this.absolute(loc.file);
    if (!uri) return;
    const doc = await vscode.workspace.openTextDocument(uri);
    const column = vscode.window.visibleTextEditors.find((e) => e.document.uri.fsPath === uri.fsPath)?.viewColumn ?? vscode.ViewColumn.One;
    const editor = await vscode.window.showTextDocument(doc, column);
    const pos = new vscode.Position(loc.line, loc.col);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
  }

  private async save(format: 'png' | 'svg' | 'mmd' | 'md', data?: string): Promise<void> {
    const d = this.current?.diagram;
    if (!d) return;
    const content = format === 'png' ? Buffer.from(data ?? '', 'base64')
      : Buffer.from(format === 'svg' ? data ?? '' : format === 'mmd' ? `${d.mermaid}\n` : `# ${d.title}\n\n\`\`\`mermaid\n${d.mermaid}\n\`\`\`\n`, 'utf8');
    if (!content.length) return;
    const name = `${d.title.replace(/[^\p{L}\p{N}_.-]+/gu, '_').replace(/^_|_$/g, '')}.${format}`;
    const dir = this.roots()[0]?.path;
    const uri = await vscode.window.showSaveDialog({ defaultUri: dir ? vscode.Uri.file(path.join(dir, name)) : undefined, filters: { [format.toUpperCase()]: [format] } });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, content);
    void vscode.window.showInformationMessage(`保存しました: ${uri.fsPath}`);
  }

  currentDiagram(): Diagram | undefined { return this.current?.diagram; }

  async onWebview(m: FromWebview): Promise<void> {
    try {
      switch (m.type) {
        case 'open': {
          // webview から受けた値は、図の nodes にある位置に限って開く
          const loc = this.current?.diagram.nodes[m.node];
          if (loc && Object.prototype.hasOwnProperty.call(this.current!.diagram.nodes, m.node)) await this.open(loc);
          break;
        }
        case 'options': if (this.current) await this.render({ ...this.current, depth: m.depth, direction: m.direction, participants: m.participants }); break;
        case 'save': await this.save(m.format, m.data); break;
        case 'copyMermaid':
          if (this.current) { await vscode.env.clipboard.writeText(this.current.diagram.mermaid); void vscode.window.showInformationMessage('Mermaid をコピーしました'); }
          break;
        case 'imageCopied': void vscode.window.showInformationMessage('画像をコピーしました'); break;
        case 'message': void vscode.window.showWarningMessage(`Code Atlas: ${m.text}`); break;
        case 'rendered':
          this.lastRender = { ok: m.ok, error: m.error };
          if (!m.ok) this.output.appendLine(`図の描画に失敗しました: ${m.error}`);
          break;
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`Code Atlas: ${(e as Error).message}`);
    }
  }

  // ---------------- 一括出力 ----------------
  async exportAll(uri?: vscode.Uri, destination?: vscode.Uri): Promise<void> {
    const model = await this.getModel();
    const dest = destination ?? (await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'ここに出力' }))?.[0];
    if (!dest) return;
    const c = vscode.workspace.getConfiguration('codeAtlas');
    const report = buildReport(model, this.scopeOf(uri), { maxDepth: c.get<number>('maxDepth', 4), maxNodes: c.get<number>('maxNodes', 150) });
    const at = (p: string) => vscode.Uri.joinPath(dest, ...p.split('/'));
    const planned = [...report.files.map((f) => f.path), ...report.diagrams.flatMap((d) => [`diagrams/${d.name}.svg`, `diagrams/${d.name}.png`])];
    const existing: string[] = [];
    for (const p of planned) {
      try { await vscode.workspace.fs.stat(at(p)); existing.push(p); } catch { /* 無ければ上書きにならない */ }
    }
    if (existing.length && !destination) {
      const ok = await vscode.window.showWarningMessage(`出力先に同じ名前のファイルが ${existing.length} 件あります。上書きしますか?`,
        { modal: true, detail: existing.slice(0, 10).join('\n') }, '上書きする');
      if (ok !== '上書きする') return;
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Code Atlas: 設計資料を出力中' }, async (progress) => {
      await vscode.workspace.fs.createDirectory(at('diagrams'));
      for (const f of report.files) await vscode.workspace.fs.writeFile(at(f.path), Buffer.from(f.content, 'utf8'));
      const failed: string[] = [];
      let writes = Promise.resolve();
      let done = 0;
      const finished = new Promise<void>((resolve) => {
        let timer: NodeJS.Timeout;
        const stop = () => { clearTimeout(timer); off(); resolve(); };
        const alive = () => {
          clearTimeout(timer);
          timer = setTimeout(() => { failed.push('画像化が応答しないため中断しました'); stop(); }, 60000);
        };
        const off = this.panel.onMessage((m) => {
          if (m.type === 'batchDone') return stop();
          if (m.type !== 'batchItem') return;
          alive();
          // 名前は自分が依頼したものに限る
          if (!report.diagrams.some((d) => d.name === m.name)) return;
          if (m.error) failed.push(`${m.name}: ${m.error}`);
          if (m.svg) writes = writes.then(() => vscode.workspace.fs.writeFile(at(`diagrams/${m.name}.svg`), Buffer.from(m.svg!, 'utf8')));
          if (m.png) writes = writes.then(() => vscode.workspace.fs.writeFile(at(`diagrams/${m.name}.png`), Buffer.from(m.png!, 'base64')));
          progress.report({ message: `図 ${++done}/${report.diagrams.length}`, increment: 100 / report.diagrams.length });
        });
        alive();
      });
      await this.panel.post({ type: 'batch', items: report.diagrams.map((d) => ({ name: d.name, mermaid: d.diagram.mermaid, svg: d.diagram.svg })) }, '設計資料の出力');
      await finished;
      await writes;
      if (failed.length) {
        this.output.appendLine(`画像化できなかった図: ${failed.length} 件`);
        failed.forEach((f) => this.output.appendLine(`  ${f}`));
        void vscode.window.showWarningMessage(`Code Atlas: ${failed.length} 件の図は画像化できませんでした(詳細は出力パネル。.mmd は出力済みです)`);
      }
    });
    void vscode.window.showInformationMessage(`設計資料を出力しました: ${dest.fsPath}`);
  }
}

export interface Api {
  getModel(force?: boolean): Promise<ProjectModel>;
  showDiagram(kind: DiagramKind, target: DiagramTarget): Promise<void>;
  exportAll(uri?: vscode.Uri, destination?: vscode.Uri): Promise<void>;
  lastRender(): { ok: boolean; error?: string } | undefined;
  /** 統合テスト用: 表示中の図と、webview からのメッセージの受け口 */
  currentDiagram(): Diagram | undefined;
  receive(message: FromWebview): Promise<void>;
}

export function activate(context: vscode.ExtensionContext): Api {
  const atlas = new CodeAtlas(context);
  context.subscriptions.push(atlas);
  const command = (name: string, run: (uri?: vscode.Uri) => Promise<unknown>) => context.subscriptions.push(vscode.commands.registerCommand(`codeAtlas.${name}`, async (uri?: vscode.Uri) => {
    try { await run(uri); } catch (e) { void vscode.window.showErrorMessage(`Code Atlas: ${(e as Error).message}`); }
  }));
  const cursor: Record<string, DiagramKind> = { callGraph: 'callBoth', callees: 'callees', callers: 'callers', sequence: 'sequence', flowchart: 'activity', timing: 'timing', impact: 'impact', variableAccess: 'access', pointer: 'pointer', state: 'state' };
  for (const [name, kind] of Object.entries(cursor)) command(name, () => atlas.fromCursor(kind));
  command('pickDiagram', () => atlas.pick());
  command('classDiagram', (uri) => atlas.forScope('class', uri));
  command('packageDiagram', (uri) => atlas.forScope('package', uri));
  command('componentDiagram', (uri) => atlas.forScope('component', uri));
  command('exportAll', (uri) => atlas.exportAll(uri));
  command('reanalyze', async () => { const m = await atlas.getModel(true); void vscode.window.showInformationMessage(`Code Atlas: 解析しました(${m.files.length} ファイル)`); });
  return {
    getModel: (force) => atlas.getModel(force),
    showDiagram: (kind, target) => atlas.showDiagram(kind, target),
    exportAll: (uri, destination) => atlas.exportAll(uri, destination),
    lastRender: () => atlas.lastRender,
    currentDiagram: () => atlas.currentDiagram(),
    receive: (message) => atlas.onWebview(message),
  };
}

export function deactivate(): void {}
