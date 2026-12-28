/** The only storage surface the core knows. Keys follow the single-table design. */
export interface Key { PK: string; SK: string }
export interface Item extends Key { [attr: string]: unknown }

export interface Store {
  get(key: Key): Promise<Item | undefined>;
  /** Missing keys are simply absent from the result. Order is not preserved. */
  getMany(keys: Key[]): Promise<Item[]>;
  /** Items of one partition in sort-key order, strongly consistent. */
  query(pk: string, opts?: { prefix?: string; limit?: number }): Promise<Item[]>;
  write(puts: Item[], deletes?: Key[]): Promise<void>;
  /** Put only if the stored item's `version` equals `expected` (undefined: item must not exist). */
  putIf(item: Item, expected: number | undefined): Promise<boolean>;
}

export class MemoryStore implements Store {
  private data = new Map<string, Map<string, Item>>();
  async get({ PK, SK }: Key) { return this.data.get(PK)?.get(SK); }
  async getMany(keys: Key[]) {
    return keys.map((k) => this.data.get(k.PK)?.get(k.SK)).filter((x): x is Item => !!x);
  }
  async query(pk: string, opts: { prefix?: string; limit?: number } = {}) {
    const rows = [...(this.data.get(pk)?.values() ?? [])]
      .filter((i) => i.SK.startsWith(opts.prefix ?? ''))
      .sort((a, b) => Buffer.compare(Buffer.from(a.SK), Buffer.from(b.SK)));
    return opts.limit ? rows.slice(0, opts.limit) : rows;
  }
  async write(puts: Item[], deletes: Key[] = []) {
    for (const k of deletes) this.data.get(k.PK)?.delete(k.SK);
    for (const i of puts) {
      let p = this.data.get(i.PK);
      if (!p) this.data.set(i.PK, (p = new Map()));
      p.set(i.SK, i);
    }
  }
  async putIf(item: Item, expected: number | undefined) {
    const current = await this.get(item);
    if ((current?.version as number | undefined) !== expected) return false;
    await this.write([item]);
    return true;
  }
  /** Every item, for tests that compare whole graphs. */
  dump(): Item[] { return [...this.data.values()].flatMap((p) => [...p.values()]); }
}
