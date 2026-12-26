/* `process` for the bundle. The settings come from supabase/config.mjs, and a secret set on the
 * project as OPENGYM_<NAME> wins over them. Secrets belong to the whole project, other functions
 * included, so one without the prefix (somebody's OPENAI_API_KEY) is not ours and is not read. */
import real from 'node:process';
import settings from '../config.mjs';

const secrets = globalThis.Deno?.env?.toObject?.() || {};
const url = (secrets.OPENGYM_URL || secrets.SUPABASE_URL || '').replace(/\/+$/, '');
const ours = secrets.OPENGYM_PLAIN_ENV === '1' ? secrets   // the tests, which set the names as Docker does
  : Object.fromEntries(Object.entries(secrets).flatMap(([k, v]) => k.startsWith('OPENGYM_') ? [[k, v], [k.slice(8), v]] : k.startsWith('SUPABASE_') ? [[k, v]] : []));
export const FUNCTION = secrets.OPENGYM_FUNCTION || 'opengym';
const env = {
  API_PUBLIC_URL: `${url}/functions/v1/${FUNCTION}`,
  TRUST_PROXY: '1',
  ...settings,
  ...ours,
  DATA_DIR: '/data', PORT: '443', MEDIA_MIN_FREE_MB: '0',
};
export const process = {
  env, argv: ['deno', 'opengym'], execPath: 'deno', pid: 1, platform: 'linux', arch: 'x64',
  version: real.version || 'v22.0.0', versions: real.versions || { node: '22.0.0' }, release: { name: 'node' },
  cwd: () => '/', getuid: () => 1000, getgid: () => 1000, umask: () => 0o22,
  uptime: () => performance.now() / 1000, hrtime: real.hrtime, memoryUsage: () => ({ rss: 0, heapUsed: 0, heapTotal: 0 }),
  nextTick: (fn, ...a) => queueMicrotask(() => fn(...a)),
  on() { return process; }, once() { return process; }, off() { return process; }, emitWarning() {},
  exit(code) { throw new Error('the server refused to start (exit ' + code + ')'); },
  stdout: { write: s => console.log(String(s).trimEnd()) }, stderr: { write: s => console.error(String(s).trimEnd()) },
};
