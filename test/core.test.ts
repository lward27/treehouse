import { describe, expect, it } from 'vitest';
import { MemoryStore } from '../src/core/store.ts';
import { runTool } from '../src/core/tools.ts';
import { index, load } from './helpers.ts';

async function graph(files: Record<string, string>) {
  const store = new MemoryStore();
  const r = await index(store, files);
  expect(r.failed).toEqual([]);
  const edges = store.dump().filter((i) => i.PK.includes('#O#'))
    .map((i) => `${i.PK.split('#O#')[1]} -${i.SK.slice(0, i.SK.indexOf('#'))}-> ${i.SK.slice(i.SK.indexOf('#') + 1)} [${i.conf}]`)
    .sort();
  return { store, edges };
}

describe('linking', () => {
  it('TypeScript: tsconfig paths, re-exports, typed receivers', async () => {
    const { edges } = await graph(load('test/fixtures/ts'));
    expect(edges).toContain('src/api/login.ts#LoginController.login -calls-> src/auth/session.ts#createSession [exact]');
    expect(edges).toContain('src/api/login.ts#LoginController.logout -calls-> src/auth/session.ts#SessionStore.save [inferred]');
    expect(edges).toContain('src/auth/session.ts#createSession -calls-> src/auth/session.ts#SessionStore.save [inferred]');
    expect(edges).toContain('src/api/login.ts -imports-> src/auth/index.ts [exact]');
    expect(edges).toContain('src/auth/index.ts -imports-> src/auth/session.ts [exact]');
  });

  it('Python: relative and package imports, typed fields', async () => {
    const { edges } = await graph(load('test/fixtures/py'));
    expect(edges).toContain('app/service.py#UserService.load -calls-> app/db.py#Database.fetch_user [inferred]');
    expect(edges).toContain('app/service.py#make_service -calls-> app/db.py#Database [exact]');
    expect(edges).toContain('app/service.py#make_service -calls-> app/service.py#UserService [exact]');
  });

  it('Rust: mod tree, use paths, associated functions', async () => {
    const { edges } = await graph(load('test/fixtures/rust'));
    expect(edges).toContain('src/lib.rs#run -calls-> src/store/mod.rs#Store.new [exact]');
    expect(edges).toContain('src/lib.rs#run -calls-> src/store/mod.rs#Store.count [inferred]');
    expect(edges).toContain('src/lib.rs#run -calls-> src/store/mod.rs#helper [exact]');
    expect(edges).toContain('src/store/mod.rs#Store.count -calls-> src/store/mod.rs#helper [exact]');
    expect(edges).toContain('src/lib.rs -imports-> src/store/mod.rs [exact]');
  });

  it('Go: module imports, package scope, struct fields', async () => {
    const { edges } = await graph(load('test/fixtures/go'));
    expect(edges).toContain('store/store.go#Store.Save -calls-> store/validate.go#validate [exact]');
    expect(edges).toContain('cmd/main.go#main -calls-> store/store.go#NewStore [exact]');
    expect(edges).toContain('cmd/main.go#Server.Handle -calls-> store/store.go#Store.Save [inferred]');
    expect(edges).toContain('cmd/main.go#main -imports-> store/store.go [exact]'.replace('#main', ''));
  });
});

describe('incremental sync', () => {
  const files = load('test/fixtures/ts');
  const snapshot = (s: MemoryStore) => s.dump()
    .filter((i) => i.PK.startsWith('V#'))
    .map((i) => JSON.stringify([i.PK, i.SK, i.data ? Buffer.from(i.data as Uint8Array).toString('base64') : { ...i }])).sort();

  it('parses only changed files and matches a full rebuild', async () => {
    const store = new MemoryStore();
    await index(store, files);
    expect((await index(store, files))).toMatchObject({ parsed: 0, changedFiles: 0, written: 0, generation: 1 });

    const edited = { ...files, 'src/auth/session.ts': files['src/auth/session.ts']!.replaceAll('createSession', 'openSession') };
    delete (edited as Record<string, string>)['src/auth/index.ts'];
    const r = await index(store, edited);
    expect(r.parsed).toBe(1);
    expect(r.generation).toBe(2);

    const fresh = new MemoryStore();
    await index(fresh, edited);
    expect(snapshot(store)).toEqual(snapshot(fresh));
  });
});

describe('tools', () => {
  it('answers each tool in compact text', async () => {
    const { store } = await graph(load('test/fixtures/ts'));
    const call = async (name: string, args = {}) => (await runTool(store, name, args)).text;
    expect(await call('repo_map')).toContain('src/auth/');
    expect(await call('outline', { path: 'src/api/login.ts' })).toContain('login(user: string)');
    expect(await call('find_symbol', { query: 'session' })).toContain('src/auth/session.ts#SessionStore');
    expect(await call('get_source', { symbols: ['createSession'] })).toContain('store.save(user);');
    expect(await call('trace', { target: 'createSession', direction: 'callers' })).toContain('LoginController.login');
    expect(await call('trace', { target: 'src/auth/session.ts', direction: 'importers', depth: 2 })).toContain('src/api/login.ts');
    expect(await call('impact', { symbols: ['SessionStore.save'] })).toContain('src/api/login.ts');
    expect(await call('status', { repo: 'repo' })).toContain('files: 4 (');
    expect((await runTool(store, 'get_source', {})).isError).toBe(true);
  });
});

describe('cases found on real repositories', () => {
  it('names the folders repo_map leaves out instead of dropping them', async () => {
    const { store } = await graph({
      'platform/src/setup.py': 'def setup():\n    pass\n',
      'platform/src/pkg/app.py': 'def app():\n    pass\n',
      'platform/src/pkg/models/user.py': 'class User:\n    pass\n',
    });
    const call = async (args = {}) => (await runTool(store, 'repo_map', args)).text;
    expect(await call()).toContain('+ not shown: 2 folders with 2 files below: pkg/ (1), pkg/models/ (1). Pass path="platform/src"');
    expect(await call({ path: 'platform/src' })).toContain('platform/src/pkg/models/  1 files');
    expect(await call({ depth: 4 })).not.toContain('not shown');
    expect(await call({ depth: 1 })).toContain('src/pkg/models/ (1)');
  });

  it('links handlers passed as values', async () => {
    const { edges } = await graph({
      'src/lib.rs': 'mod routes;\n',
      'src/routes.rs': 'pub fn router() { route("/x", get(handler)); }\nasync fn handler() {}\n',
      'web/a.ts': 'function onTick() {}\nexport function start() { setInterval(onTick, 5); }\n',
    });
    expect(edges).toContain('src/routes.rs#router -references-> src/routes.rs#handler [exact]');
    expect(edges).toContain('web/a.ts#start -references-> web/a.ts#onTick [exact]');
  });

  it('finds the Python source root from the package layout', async () => {
    const { edges } = await graph({
      'platform/src/pkg/__init__.py': '',
      'platform/src/pkg/services/__init__.py': '',
      'platform/src/pkg/services/auth.py': 'def validate_key(k):\n    return k\n',
      'platform/src/pkg/routers/__init__.py': '',
      'platform/src/pkg/routers/keys.py': 'from pkg.services import auth\n\ndef check(k):\n    return auth.validate_key(k)\n',
    });
    expect(edges).toContain('platform/src/pkg/routers/keys.py#check -calls-> platform/src/pkg/services/auth.py#validate_key [exact]');
  });
});
