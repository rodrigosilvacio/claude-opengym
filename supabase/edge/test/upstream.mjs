/* Runs the server's own tests (api/test/server-*.test.js) against the edge bundle: a copy of api/
 * whose server.js is launcher.mjs.  DENO=/path/to/deno node upstream.mjs [name ...] */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opengym-edge-'));
const api = path.join(dir, 'api');
fs.cpSync(root + 'api', api, { recursive: true, filter: f => !f.startsWith(root + 'api/node_modules') });
fs.symlinkSync(root + 'api/node_modules', path.join(api, 'node_modules'));
for (const d of ['frontend', 'catalogue', 'mcp', 'docs', 'web']) fs.symlinkSync(root + d, path.join(dir, d));
fs.writeFileSync(path.join(api, 'server.js'), fs.readFileSync(new URL('launcher.mjs', import.meta.url), 'utf8')
  .replace('%CONFIG%', root + 'supabase/config.mjs').replace('%BUNDLE%', root + 'supabase/functions/opengym/index.js'));
const names = process.argv.slice(2);
const tests = fs.readdirSync(path.join(api, 'test')).filter(f => (names.length ? names.some(n => f.includes(n)) : /^server-.*\.test\.js$/.test(f))).map(f => 'test/' + f);

// What a test of the Node server measures that an edge function does not have. Anything else that
// fails is a fault, and so is one of these that starts to pass (then it leaves the list).
const NOT_HERE = {
  'the fake clock is a module loaded into node (--import)': [
    /^hidden keeps the athlete listed/, /^a heartbeat after hidden/, /^the 70 s expiry/, /^a second hidden/, /^Dec 1 from 18:00/, /^switched on again before the evening/],
  'recovery over a Unix socket: on Supabase it is a line of SQL (docs/SUPABASE.md)': [/^recover\.js asks the running server/, /^the admin socket is private/],
  'reads of the disk are counted, or the source of server.js is read': [/^the cache holds at most 64/, /^an entry nobody has polled/, /^the three hot-path state reads/, /^writeStateAs, commitState and removeAccount/, /^server\.js gives a slow upload/],
  'free space, permissions and faults of a local disk': [/^507 when the disk/, /^PUT \/api\/data still answers 200 when the media/, /^folders are 0700/],
  'requests take turns in one isolate, so nothing overlaps there': [/^a third upload while two/, /^sign-ins still running when an admin/, /^sign-ins with the old password still running/],
  'the address comes from Supabase\'s proxy, never from a socket': [/^twenty failures from one address/, /^without TRUST_PROXY/],
  'the gateway deals with slow bodies and with paths written oddly': [/^a trickled body/, /^a path that only normalizes/],
  'the push goes out after the commit, so its log line comes after the answer': [/^a private literal already stored/],
};
const known = name => Object.values(NOT_HERE).flat().some(re => re.test(name));
const child = spawn(process.execPath, ['--test', '--test-reporter=tap', '--test-concurrency=2', ...tests], { cwd: api, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, DENO: process.env.DENO || 'deno' } });
let out = '';
child.stdout.on('data', d => { out += d; });
child.on('close', () => {
  const failed = [...out.matchAll(/^not ok \d+ - (.*)$/gm)].map(m => m[1].replace(/\\(.)/g, '$1')), passed = [...out.matchAll(/^ok \d+ - (.*)$/gm)].length;
  const faults = failed.filter(n => !known(n));
  if (process.env.VERBOSE || faults.length) console.log(out);
  for (const n of faults) console.log('FAILED', n);
  console.log(`${passed} passed, ${failed.length - faults.length} do not apply to an edge function, ${faults.length} failed`);
  process.exit(faults.length || !(passed + failed.length) ? 1 : 0);
});
