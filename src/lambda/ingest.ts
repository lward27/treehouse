import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { Extractor } from '../core/extract/parser.ts';
import { commit, plan, upload, validateName } from '../core/indexer.ts';
import { refKey } from '../core/keys.ts';
import { authorized, bodyText, json, store, type UrlEvent, type UrlResult } from './http.ts';

const db = store();
// Grammars sit next to the bundle, in the deployment package.
const extractor = new Extractor(async (file) => readFile(new URL(`./wasm/${file}`, import.meta.url)));

export async function handler(event: UrlEvent): Promise<UrlResult> {
  if (!authorized(event)) return json(401, { error: 'unauthorized' });
  try {
    const headers = event.headers ?? {};
    // Large bodies arrive gzipped to stay under the request size limit.
    const text = headers['content-encoding'] === 'gzip'
      ? gunzipSync(Buffer.from(event.body ?? '', 'base64'), { maxOutputLength: 50_000_000 }).toString('utf8')
      : bodyText(event);
    const req = JSON.parse(text);
    switch (req.op) {
      case 'head': {
        const meta = await db.get(refKey(validateName('repo', req.repo), validateName('ref', req.ref)));
        return json(200, { commit: meta?.commit });
      }
      case 'plan': return json(200, { missing: await plan(db, req.files) });
      case 'upload': return json(200, await upload(db, extractor, req.files));
      case 'commit': return json(200, await commit(db, req));
      default: return json(400, { error: `unknown op ${req.op}` });
    }
  } catch (err) {
    console.error(err);
    const message = (err as Error).message;
    return json(/another sync/.test(message) ? 409 : /^(invalid|not uploaded)/.test(message) ? 400 : 500, { error: message });
  }
}
