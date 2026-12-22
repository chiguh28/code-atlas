export interface User {
  id: string;
  name: string;
}

export enum Mode { Read, Write }

export abstract class BaseRepository {
  protected count = 0;
}

export class Repository extends BaseRepository {
  async load(id: string): Promise<User | undefined> {
    this.count++;
    return { id, name: id };
  }
}
