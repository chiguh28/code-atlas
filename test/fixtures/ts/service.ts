import { Repository, User } from './repo';

export let cacheHits = 0;

export class UserService {
  private cache: Map<string, User> = new Map();
  constructor(private readonly repo: Repository) {}

  async find(id: string): Promise<User | undefined> {
    const hit = this.cache.get(id);
    if (hit) {
      cacheHits++;
      return hit;
    }
    const user = await this.repo.load(id);
    if (user) this.cache.set(id, user);
    return user;
  }
}
