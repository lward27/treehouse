// One bundle per Lambda (the deployment package) and one for the CLI.
import { build } from 'esbuild';
import { cpSync, mkdirSync, rmSync, chmodSync } from 'node:fs';

rmSync('dist', { recursive: true, force: true });
const common = {
  bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};
for (const name of ['query', 'ingest']) {
  // The AWS SDK ships with the Lambda Node.js runtime.
  await build({ ...common, entryPoints: [`src/lambda/${name}.ts`], outfile: `dist/lambda/${name}/index.mjs`, external: ['@aws-sdk/*'], minify: true });
}
mkdirSync('dist/lambda/ingest/wasm', { recursive: true });
cpSync('node_modules/web-tree-sitter/web-tree-sitter.wasm', 'dist/lambda/ingest/wasm/web-tree-sitter.wasm');
for (const g of ['-typescript', '-tsx', '-javascript', '-python', '-rust', '-go']) {
  cpSync(`node_modules/@vscode/tree-sitter-wasm/wasm/tree-sitter${g}.wasm`, `dist/lambda/ingest/wasm/tree-sitter${g}.wasm`);
}
await build({ ...common, entryPoints: ['src/cli/treehouse.ts'], outfile: 'dist/cli/treehouse.js' });
chmodSync('dist/cli/treehouse.js', 0o755);
