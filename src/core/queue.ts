/** 変更されたパスを貯め、反映できるときに順番に反映する(反映中・準備前に来た分は続けて処理) */
export class ChangeQueue {
  private paths = new Set<string>();
  private running = false;
  constructor(private apply: (paths: string[]) => Promise<void>, private ready: () => boolean) {}

  add(path: string): void { this.paths.add(path); }
  /** 全体を読み直すときは、貯まった分は要らない */
  clear(): void { this.paths.clear(); }

  async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.paths.size && this.ready()) {
        const batch = [...this.paths];
        this.paths.clear();
        await this.apply(batch);
      }
    } finally {
      this.running = false;
    }
  }
}
