import { DynamoDBClient, type DynamoDBClientConfig } from '@aws-sdk/client-dynamodb';
import { BatchGetCommand, BatchWriteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, TransactWriteCommand } from '@aws-sdk/lib-dynamodb';
import type { Item, Key, Store } from '../core/store.ts';

const PARALLEL = 8;

/** A sort key may not exceed 1024 bytes and a partition key 2048. */
const tooLong = (k: Key) => Buffer.byteLength(k.SK) > 1024 || Buffer.byteLength(k.PK) > 2048;

export class DynamoStore implements Store {
  private doc: DynamoDBDocumentClient;
  private table: string;
  private transact: boolean;
  /**
   * `transact` groups writes into transactions. DynamoDB Local syncs to disk once per
   * request rather than per batched item, so this is about 14x faster there. On AWS it
   * would double the write cost, so leave it off.
   */
  constructor(table: string, config: DynamoDBClientConfig = {}, transact = false) {
    this.table = table;
    this.transact = transact;
    this.doc = DynamoDBDocumentClient.from(new DynamoDBClient({ maxAttempts: 8, ...config }), {
      marshallOptions: { removeUndefinedValues: true },
    });
  }

  async get(key: Key) {
    if (tooLong(key)) return undefined;
    const r = await this.doc.send(new GetCommand({ TableName: this.table, Key: { PK: key.PK, SK: key.SK }, ConsistentRead: true }));
    return r.Item as Item | undefined;
  }

  async getMany(keys: Key[]) {
    const unique = [...new Map(keys.filter((k) => !tooLong(k)).map((k) => [`${k.PK}\0${k.SK}`, { PK: k.PK, SK: k.SK }])).values()];
    const out: Item[] = [];
    await inBatches(unique, 100, async (batch) => {
      let pending: Record<string, unknown>[] = batch as any;
      for (let attempt = 0; pending.length; attempt++) {
        const r = await this.doc.send(new BatchGetCommand({ RequestItems: { [this.table]: { Keys: pending, ConsistentRead: true } } }));
        out.push(...((r.Responses?.[this.table] ?? []) as Item[]));
        pending = (r.UnprocessedKeys?.[this.table]?.Keys ?? []) as Record<string, unknown>[];
        if (pending.length) await backoff(attempt);
      }
    });
    return out;
  }

  async query(pk: string, opts: { prefix?: string; limit?: number } = {}) {
    const out: Item[] = [];
    let start: Record<string, unknown> | undefined;
    if (Buffer.byteLength(pk) > 2048) return out;
    do {
      const r = await this.doc.send(new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: opts.prefix ? 'PK = :pk AND begins_with(SK, :p)' : 'PK = :pk',
        ExpressionAttributeValues: opts.prefix ? { ':pk': pk, ':p': opts.prefix } : { ':pk': pk },
        ConsistentRead: true,
        ExclusiveStartKey: start,
        Limit: opts.limit ? opts.limit - out.length : undefined,
      }));
      out.push(...((r.Items ?? []) as Item[]));
      start = r.LastEvaluatedKey;
    } while (start && (!opts.limit || out.length < opts.limit));
    return out;
  }

  async write(puts: Item[], deletes: Key[] = []) {
    // One request per key: a batch may not name the same key twice.
    const requests = new Map<string, any>();
    for (const k of deletes) if (!tooLong(k)) requests.set(`${k.PK}\0${k.SK}`, { DeleteRequest: { Key: { PK: k.PK, SK: k.SK } } });
    for (const item of puts) if (!tooLong(item)) requests.set(`${item.PK}\0${item.SK}`, { PutRequest: { Item: item } });
    if (this.transact) return this.writeTransactions([...requests.values()]);
    await inBatches([...requests.values()], 25, async (batch) => {
      let pending = batch;
      for (let attempt = 0; pending.length; attempt++) {
        const r = await this.doc.send(new BatchWriteCommand({ RequestItems: { [this.table]: pending } }));
        pending = r.UnprocessedItems?.[this.table] ?? [];
        if (pending.length) await backoff(attempt);
      }
    });
  }

  private async writeTransactions(requests: any[]) {
    // At most 100 actions and 4 MB per transaction.
    const groups: any[][] = [];
    let bytes = Infinity;
    for (const r of requests) {
      const { data, terms } = (r.PutRequest?.Item ?? {}) as { data?: Uint8Array; terms?: Uint8Array };
      const size = data || terms ? (data?.length ?? 0) + (terms?.length ?? 0) + 1000 : 4000;
      if (bytes + size > 3_000_000 || groups.at(-1)!.length >= 100) { groups.push([]); bytes = 0; }
      groups.at(-1)!.push(r.PutRequest
        ? { Put: { TableName: this.table, Item: r.PutRequest.Item } }
        : { Delete: { TableName: this.table, Key: r.DeleteRequest.Key } });
      bytes += size;
    }
    for (const TransactItems of groups) await this.doc.send(new TransactWriteCommand({ TransactItems }));
  }

  async putIf(item: Item, expected: number | undefined) {
    try {
      await this.doc.send(new PutCommand({
        TableName: this.table, Item: item,
        ...(expected === undefined
          ? { ConditionExpression: 'attribute_not_exists(PK)' }
          : { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': expected } }),
      }));
      return true;
    } catch (err) {
      if ((err as Error).name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  }
}

const backoff = (attempt: number) => new Promise((r) => setTimeout(r, Math.min(2000, 25 * 2 ** attempt)));

async function inBatches<T>(items: T[], size: number, run: (batch: T[]) => Promise<void>) {
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PARALLEL, batches.length) }, async () => {
    while (next < batches.length) await run(batches[next++]!);
  }));
}
