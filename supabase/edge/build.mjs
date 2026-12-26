/* Bundles the server into supabase/functions/opengym/index.js, the one file Supabase runs.
 *   node supabase/edge/build.mjs           (npm ci in api/, mcp/ and supabase/edge/ first)
 *   node supabase/edge/build.mjs --check   fails when the committed bundle is not this source's */
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '../..');
const out = path.join(root, 'supabase/functions/opengym/index.js');
const ours = { fs: 'fs.js', http: 'http.js', child_process: 'stubs.js', undici: 'stubs.js' };
const builtins = new Set(builtinModules);

// What the CommonJS packages require() of node: imported once at the top of the bundle.
const required = ['assert', 'buffer', 'crypto', 'events', 'https', 'net', 'os', 'path', 'stream', 'tls', 'tty', 'url', 'util', 'zlib'];

const plugin = {
  name: 'opengym-edge',
  setup(b) {
    b.onResolve({ filter: /^(node:)?(fs|http|child_process|undici)$/ }, a => ({ path: path.join(here, ours[a.path.replace('node:', '')]) }));
    b.onLoad({ filter: /catalogue-hashes\.json$/ }, a => ({ contents: JSON.stringify(JSON.parse(fs.readFileSync(a.path, 'utf8'))), loader: 'text' }));
    // The MCP SDK's transport for node's http server; main.js answers with the web one.
    b.onResolve({ filter: /server\/streamableHttp\.js$/ }, () => ({ path: path.join(here, 'stubs.js') }));
    b.onResolve({ filter: /^@anthropic-ai\/claude-agent-sdk$/ }, a => ({ path: a.path, external: true }));
    b.onResolve({ filter: /.*/ }, a => {
      const n = a.path.replace(/^node:/, '');
      if (!builtins.has(n)) return null;
      // require() of a built-in inside a CommonJS package becomes an import: an edge function has no require.
      if (a.kind === 'require-call') return { path: n, namespace: 'builtin' };
      return { path: 'node:' + n, external: true };
    });
    b.onLoad({ filter: /.*/, namespace: 'builtin' }, a => {
      if (!required.includes(a.path)) throw new Error(`add ${a.path} to required in build.mjs`);
      return { contents: `module.exports = __node_${a.path};`, loader: 'js' };
    });
  },
};
const r = await build({
  entryPoints: [path.join(here, 'main.js')], bundle: true, format: 'esm', platform: 'neutral', target: 'es2023',
  mainFields: ['module', 'main'], conditions: ['node', 'import', 'default'], minifySyntax: true, minifyWhitespace: true, keepNames: false,
  nodePaths: [path.join(root, 'api/node_modules'), path.join(root, 'mcp/node_modules')],
  // Supabase may load the bundle from an address; the server's own paths expect a file.
  define: { 'import.meta.url': '"file:///opengym/api/server.js"' },
  inject: [path.join(here, 'inject.js')], plugins: [plugin], write: false, legalComments: 'none', absWorkingDir: root,
  banner: { js: '// Built from api/, mcp/ and supabase/ by supabase/edge/build.mjs. AGPL-3.0-or-later. Do not edit.\n' + required.map(n => `import __node_${n} from 'node:${n}';`).join('\n') }, logLevel: 'warning',
});
const code = r.outputFiles[0].contents;
if (process.argv.includes('--check')) {
  if (!fs.existsSync(out) || !fs.readFileSync(out).equals(Buffer.from(code))) { console.error('supabase/functions/opengym/index.js is out of date: run node supabase/edge/build.mjs'); process.exit(1); }
} else fs.writeFileSync(out, code);
console.log(`supabase/functions/opengym/index.js: ${(code.length / 1024).toFixed(0)} KB`);
