/* `process` for the bundle. The settings come from supabase/config.mjs, and a secret set on the
 * project (supabase secrets set NAME=value, or the dashboard) wins over them. */
import real from 'node:process';
import settings from '../config.mjs';

const secrets = globalThis.Deno?.env?.toObject?.() || {};
const url = (secrets.OPENGYM_URL || secrets.SUPABASE_URL || '').replace(/\/+$/, '');
export const FUNCTION = secrets.OPENGYM_FUNCTION || 'opengym';
const env = {
  API_PUBLIC_URL: `${url}/functions/v1/${FUNCTION}`,
  TRUST_PROXY: '1',
  ...settings,
  ...secrets,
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
