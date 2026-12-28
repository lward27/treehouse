/** Function URL (payload 2.0) events to web Request/Response, plus bearer auth. */
import { createHash, timingSafeEqual } from 'node:crypto';
import { DynamoStore } from '../store/dynamo.ts';

export interface UrlEvent {
  rawPath?: string;
  rawQueryString?: string;
  headers?: Record<string, string>;
  body?: string;
  isBase64Encoded?: boolean;
  requestContext?: { http?: { method?: string } };
}
export interface UrlResult { statusCode: number; headers?: Record<string, string>; body?: string }

export const store = () => {
  // Set only for the local stack; on AWS the SDK finds DynamoDB itself.
  const endpoint = process.env.TREEHOUSE_DYNAMO_ENDPOINT;
  return new DynamoStore(process.env.TREEHOUSE_TABLE ?? 'treehouse', endpoint ? { endpoint } : {}, !!endpoint);
};

export function authorized(event: UrlEvent): boolean {
  const expected = process.env.TREEHOUSE_TOKEN;
  if (!expected) return false; // Never serve source code without a token configured.
  const headers = Object.fromEntries(Object.entries(event.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(headers.authorization ?? ''), digest(`Bearer ${expected}`));
}

export const bodyText = (e: UrlEvent) => (e.isBase64Encoded ? Buffer.from(e.body ?? '', 'base64').toString('utf8') : e.body ?? '');

export const json = (statusCode: number, value: unknown): UrlResult => ({
  statusCode, headers: { 'content-type': 'application/json' }, body: JSON.stringify(value),
});
