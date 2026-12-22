/** 拡張本体 ⇔ worker / webview のメッセージ */
import type { Diagram, ProjectModel } from './core/model';
import type { ProjectOptions } from './core/project';
import type { Root } from './core/scan';

export type ToWorker =
  | { id: number; type: 'scan'; roots: Root[]; options: ProjectOptions; wasmDir: string }
  | { id: number; type: 'update'; paths: string[] };
export type FromWorker =
  | { id: number; type: 'progress'; done: number; total: number }
  | { id: number; type: 'result'; model: ProjectModel }
  | { id: number; type: 'error'; message: string };

export interface ViewState {
  diagram: Diagram; depth: number; direction: 'LR' | 'TD'; participants: 'function' | 'file';
}
export type ToWebview =
  | { type: 'show'; state: ViewState }
  | { type: 'batch'; items: { name: string; mermaid: string; svg?: string }[] };
export type FromWebview =
  | { type: 'ready' }
  | { type: 'rendered'; ok: boolean; error?: string }
  | { type: 'open'; node: string }
  | { type: 'options'; depth: number; direction: 'LR' | 'TD'; participants: 'function' | 'file' }
  | { type: 'save'; format: 'png' | 'svg' | 'mmd' | 'md'; data?: string }
  | { type: 'copyMermaid' }
  | { type: 'imageCopied' }
  | { type: 'message'; text: string }
  | { type: 'batchItem'; name: string; svg?: string; png?: string; error?: string }
  | { type: 'batchDone' };
