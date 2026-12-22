import { parentPort } from 'node:worker_threads';
import { initParser } from './core/parser';
import { Project } from './core/project';
import type { FromWorker, ToWorker } from './protocol';

let project: Project | undefined;
let queue: Promise<void> = Promise.resolve();
const post = (m: FromWorker) => parentPort!.postMessage(m);

async function handle(msg: ToWorker): Promise<void> {
  try {
    if (msg.type === 'scan') {
      await initParser(msg.wasmDir);
      project = new Project(msg.roots, msg.options);
      const model = await project.scan((done, total) => { if (done % 20 === 0 || done === total) post({ id: msg.id, type: 'progress', done, total }); });
      post({ id: msg.id, type: 'result', model });
    } else {
      if (!project) throw new Error('解析が済んでいません');
      post({ id: msg.id, type: 'result', model: await project.update(msg.paths) });
    }
  } catch (e) {
    post({ id: msg.id, type: 'error', message: (e as Error).stack ?? String(e) });
  }
}

parentPort!.on('message', (msg: ToWorker) => { queue = queue.then(() => handle(msg)); });
