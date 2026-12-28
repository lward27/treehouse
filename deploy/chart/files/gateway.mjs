// Local stand-in for Lambda Function URLs: HTTP in, payload 2.0 event to the runtime emulator.
// Not deployed to AWS.
import http from 'node:http';

const ROUTES = { '/ingest': 'ingest', '/mcp': 'query' };
const LIMIT = 6 * 1024 * 1024; // Same request limit as a Function URL.
const queues = {};

/** The emulator runs one invocation at a time, so calls to a function are serialised. */
function enqueue(name, task) {
  const next = (queues[name] ?? Promise.resolve()).then(task, task);
  queues[name] = next.catch(() => {});
  return next;
}

function invoke(host, event) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(event);
    const req = http.request({ host, port: 8080, method: 'POST', path: '/2015-03-31/functions/function/invocations',
      headers: { 'content-length': Buffer.byteLength(body) } }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://local');
  if (url.pathname === '/healthz') return res.end('ok');
  const target = ROUTES[url.pathname];
  if (!target) return res.writeHead(404).end();
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    if ((size += c.length) > LIMIT) return res.writeHead(413).end();
    chunks.push(c);
  }
  const event = {
    version: '2.0', rawPath: url.pathname, rawQueryString: url.search.slice(1), headers: req.headers,
    requestContext: { http: { method: req.method, path: url.pathname } },
    body: Buffer.concat(chunks).toString('base64'), isBase64Encoded: true,
  };
  try {
    const out = JSON.parse(await enqueue(target, () => invoke(target, event)));
    if (typeof out.statusCode !== 'number') throw new Error(out.errorMessage ?? 'bad function response');
    res.writeHead(out.statusCode, out.headers).end(out.isBase64Encoded ? Buffer.from(out.body, 'base64') : out.body);
  } catch (err) {
    console.error(target, err.message);
    res.writeHead(502).end(JSON.stringify({ error: err.message }));
  }
});
server.requestTimeout = 0;
server.listen(8080);
