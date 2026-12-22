/** worker の起動と解析結果の保持 */
import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import type { ProjectModel } from './core/model';
import type { ProjectOptions } from './core/project';
import type { Root } from './core/scan';
import type { FromWorker, ToWorker } from './protocol';

type Request = ToWorker extends infer T ? (T extends ToWorker ? Omit<T, 'id'> : never) : never;

export class Analyzer {
  private worker?: Worker;
  private seq = 0;
  private pending = new Map<number, { resolve: (m: ProjectModel) => void; reject: (e: Error) => void; progress?: (done: number, total: number) => void }>();
  constructor(private dist: string) {}

  private start(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(path.join(this.dist, 'worker.js'));
    w.on('message', (m: FromWorker) => {
      const p = this.pending.get(m.id);
      if (!p) return;
      if (m.type === 'progress') return p.progress?.(m.done, m.total);
      this.pending.delete(m.id);
      if (m.type === 'result') p.resolve(m.model);
      else p.reject(new Error(m.message));
    });
    const fail = (e: Error) => {
      this.pending.forEach((p) => p.reject(e));
      this.pending.clear();
      this.worker = undefined;
    };
    w.on('error', fail);
    w.on('exit', (code) => fail(new Error(`解析プロセスが終了しました(コード ${code})`)));
    return (this.worker = w);
  }

  private request(msg: Request, progress?: (done: number, total: number) => void): Promise<ProjectModel> {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, progress });
      this.start().postMessage({ ...msg, id });
    });
  }
  scan(roots: Root[], options: ProjectOptions, progress?: (done: number, total: number) => void): Promise<ProjectModel> {
    return this.request({ type: 'scan', roots, options, wasmDir: path.join(this.dist, 'wasm') }, progress);
  }
  update(paths: string[]): Promise<ProjectModel> {
    return this.request({ type: 'update', paths });
  }
  get running(): boolean { return !!this.worker; }
  dispose(): void {
    const w = this.worker;
    this.worker = undefined;
    w?.removeAllListeners('exit');
    void w?.terminate();
  }
}
