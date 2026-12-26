/* node:fs for the API when it runs on Supabase: the files of DATA_DIR held in memory, with what a
 * transaction (store.js) needs to know about them.
 *
 * Only the calls the API makes are here. A node is immutable once it is committed: every write puts
 * a new one in its place, and the first change to a path since the last commit keeps the old node
 * in `base`, which is both the diff to send and the way back when a commit is refused.
 *
 * node: { data: Buffer|string|null, size, mtimeMs, ver, obj, lazy, base, tail, used }
 *   data null  the body is not in this isolate yet. Reading it records a miss and throws; the
 *              transaction then fetches it and runs again.
 *   ver        the version Postgres gave it, 0 = never committed
 *   obj        its object in Storage (photos and videos), whose bytes are never in Postgres
 *   tail       what was appended to the committed file `base` (audit.log): sent alone */
import { Writable, Readable } from 'node:stream';

export const ROOT = '/data/';
export const files = new Map();      // '/data/db.json' -> node
export const base = new Map();       // changed since the last commit -> the node before (or undefined)
const dirs = new Set(['/', '/data', '/tmp']);
const fds = new Map();
let nextFd = 10;
let onMiss = () => {};
export const setMissHandler = fn => { onMiss = fn; };

const err = (code, call, p) => Object.assign(new Error(`${code}: ${call} '${p}'`), { code, syscall: call, path: p });
const norm = p => { const s = String(p).replace(/\/+/g, '/').replace(/\/\.(?=\/|$)/g, ''); return s.length > 1 ? s.replace(/\/$/, '') : s; };
const parent = p => p.slice(0, p.lastIndexOf('/')) || '/';
const isDir = p => { if (dirs.has(p)) return true; const pre = p + '/'; for (const k of files.keys()) if (k.startsWith(pre)) return true; return false; };
const sizeOf = d => (typeof d === 'string' ? Buffer.byteLength(d) : d.length);
const node = data => ({ data, size: sizeOf(data), mtimeMs: Date.now(), ver: 0, obj: null, lazy: false, used: Date.now() });

function touch(p) { if (!base.has(p)) base.set(p, files.get(p)); }
function put(p, n) {
  if (!isDir(parent(p))) throw err('ENOENT', 'open', p);
  touch(p); files.set(p, n);
}
function drop(p) { touch(p); files.delete(p); }
function body(p, n) {
  n.used = Date.now();
  if (n.data == null) { onMiss(p); throw err('EMISS', 'read', p); }
  return n.data;
}
const asBuffer = d => (typeof d === 'string' ? Buffer.from(d) : d);
const need = (p, call) => { const n = files.get(p); if (!n) throw err(isDir(p) ? 'EISDIR' : 'ENOENT', call, p); return n; };

function stats(p, n) {
  const dir = !n;
  const ms = n ? n.mtimeMs : 0;
  return {
    size: n ? n.size : 0, mtimeMs: ms, ctimeMs: ms, birthtimeMs: ms, atimeMs: ms, mtime: new Date(ms), ctime: new Date(ms),
    mode: dir ? 0o40700 : 0o100600, uid: 0, gid: 0, nlink: 1, dev: 1, ino: 1,
    isFile: () => !dir, isDirectory: () => dir, isSymbolicLink: () => false, isSocket: () => false,
  };
}
function statSync(p0, o) {
  const p = norm(p0);
  const n = files.get(p);
  if (!n && !isDir(p)) { if (o?.throwIfNoEntry === false) return undefined; throw err('ENOENT', 'stat', p); }
  return stats(p, n);
}
function readFileSync(f, o) {
  const enc = typeof o === 'string' ? o : o?.encoding;
  let p, n;
  if (typeof f === 'number') { p = fds.get(f).path; n = fds.get(f).node; } else { p = norm(f); n = need(p, 'open'); }
  const d = body(p, n);
  if (enc) return typeof d === 'string' ? d : d.toString(enc);
  return Buffer.from(asBuffer(d));
}
const toData = c => (typeof c === 'string' ? c : Buffer.from(c.buffer ? Buffer.from(c.buffer, c.byteOffset, c.byteLength) : c));
// A write through a descriptor: onto the node the descriptor opened, wherever it was renamed to.
function fdWrite(fd, data) {
  const h = fds.get(fd);
  if (!h) throw err('EBADF', 'write', fd);
  if (h.node.ver) { const n = node(asBuffer(body(h.path, h.node))); put(h.path, n); h.node = n; }
  const n = h.node;
  n.data = n.size ? Buffer.concat([asBuffer(n.data), asBuffer(data)]) : data;
  n.size = sizeOf(n.data); n.mtimeMs = Date.now();
}
function writeFileSync(f, content) {
  if (typeof f === 'number') return fdWrite(f, toData(content));
  put(norm(f), node(toData(content)));
}
function appendFileSync(f, content) {
  const p = norm(f), cur = files.get(p), add = toData(content);
  if (!cur) return put(p, node(add));
  const old = body(p, cur);
  const n = node(typeof old === 'string' && typeof add === 'string' ? old + add : Buffer.concat([asBuffer(old), asBuffer(add)]));
  if (typeof n.data === 'string') {
    if (cur.ver) { n.base = cur; n.tail = add; } else if (cur.tail != null) { n.base = cur.base; n.tail = cur.tail + add; }
  }
  put(p, n);
}
function openSync(p0, flags = 'r') {
  const p = norm(p0), f = String(flags);
  let n = files.get(p);
  if (!n && isDir(p)) { fds.set(++nextFd, { path: p, dir: true }); return nextFd; }
  if (f.includes('x') && n) throw err('EEXIST', 'open', p);
  if (f.startsWith('w')) { n = node(''); put(p, n); }
  else if (!n) { if (!f.startsWith('a')) throw err('ENOENT', 'open', p); n = node(''); put(p, n); }
  fds.set(++nextFd, { path: p, node: n, pos: 0 });
  return nextFd;
}
function readSync(fd, buf, off = 0, len = buf.length - off, pos = null) {
  if (off && typeof off === 'object') ({ offset: off = 0, length: len = buf.length - off, position: pos = null } = off);
  const h = fds.get(fd);
  if (!h) throw err('EBADF', 'read', fd);
  const d = asBuffer(body(h.path, h.node));
  const at = pos == null ? h.pos : Number(pos);
  const n = Math.max(0, Math.min(len, d.length - at));
  if (n) d.copy(buf, off, at, at + n);
  if (pos == null) h.pos += n;
  return n;
}
function readdirSync(p0, o) {
  const p = norm(p0);
  if (!isDir(p)) throw err(files.has(p) ? 'ENOTDIR' : 'ENOENT', 'scandir', p);
  const pre = p === '/' ? '/' : p + '/', kinds = new Map();
  for (const k of files.keys()) if (k.startsWith(pre)) { const r = k.slice(pre.length), i = r.indexOf('/'); kinds.set(i < 0 ? r : r.slice(0, i), i >= 0); }
  for (const k of dirs) if (k.startsWith(pre) && k !== p) { const r = k.slice(pre.length).split('/')[0]; if (r && !kinds.has(r)) kinds.set(r, true); }
  const names = [...kinds.keys()].sort();
  if (!o?.withFileTypes) return names;
  return names.map(name => ({ name, parentPath: p, path: p, isDirectory: () => kinds.get(name), isFile: () => !kinds.get(name), isSymbolicLink: () => false }));
}
function mkdirSync(p0, o) {
  const p = norm(p0);
  if (files.has(p)) throw err('EEXIST', 'mkdir', p);
  if (!o?.recursive) { if (isDir(p)) throw err('EEXIST', 'mkdir', p); if (!isDir(parent(p))) throw err('ENOENT', 'mkdir', p); }
  for (let d = p; d !== '/'; d = parent(d)) dirs.add(d);
}
function rmSync(p0, o) {
  const p = norm(p0);
  if (files.has(p)) return drop(p);
  if (!isDir(p)) { if (o?.force) return; throw err('ENOENT', 'rm', p); }
  if (!o?.recursive) throw err('EISDIR', 'rm', p);
  for (const k of [...files.keys()]) if (k.startsWith(p + '/')) drop(k);
  for (const k of [...dirs]) if (k === p || k.startsWith(p + '/')) dirs.delete(k);
}
// A copy keeps the bytes and none of what ties the original to its row or object.
const copyOf = (p, n) => ({ ...node(body(p, n)) });

const fs = {
  constants: { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1 },
  existsSync: p => { const q = norm(p); return files.has(q) || isDir(q); },
  statSync, lstatSync: statSync,
  fstatSync: fd => stats(fds.get(fd).path, fds.get(fd).node),
  statfsSync: () => ({ bavail: 2 ** 30, bfree: 2 ** 30, blocks: 2 ** 31, bsize: 4096 }),
  accessSync: p => { statSync(p); },
  readFileSync, writeFileSync, appendFileSync, openSync, readSync, readdirSync, mkdirSync, rmSync,
  writeSync: (fd, d) => { fdWrite(fd, toData(d)); return sizeOf(d); },
  closeSync: fd => { if (!fds.delete(fd)) throw err('EBADF', 'close', fd); },
  fsyncSync() {}, chmodSync() {}, chownSync() {}, utimesSync() {},
  renameSync(a0, b0) { const a = norm(a0), b = norm(b0), n = need(a, 'rename'); if (a === b) return; put(b, n.ver ? copyOf(a, n) : n); drop(a); },
  unlinkSync: p0 => { const p = norm(p0); need(p, 'unlink'); drop(p); },
  rmdirSync: p => { const q = norm(p); if (readdirSync(q).length) throw err('ENOTEMPTY', 'rmdir', q); dirs.delete(q); },
  copyFileSync(a0, b0) { const a = norm(a0); put(norm(b0), copyOf(a, need(a, 'copyfile'))); },
  linkSync(a0, b0) { const a = norm(a0), b = norm(b0); if (files.has(b)) throw err('EEXIST', 'link', b); put(b, copyOf(a, need(a, 'link'))); },
  mkdtempSync(pre) { const p = pre + Math.random().toString(36).slice(2, 8); mkdirSync(p, { recursive: true }); return p; },
  createWriteStream(p0, o = {}) {
    const p = norm(p0), parts = [];
    const fd = openSync(p, o.flags || 'w');
    const n = fds.get(fd).node;
    return new Writable({
      highWaterMark: o.highWaterMark,
      write(c, _e, cb) { parts.push(Buffer.from(c)); cb(); },
      final(cb) { n.data = Buffer.concat(parts); n.size = n.data.length; n.mtimeMs = Date.now(); parts.length = 0; cb(); },
      destroy(e, cb) { fds.delete(fd); cb(e); },
    });
  },
  createReadStream(p, o = {}) {
    const d = o.fd != null ? readFileSync(o.fd) : readFileSync(p);
    if (o.fd != null) fds.delete(o.fd);
    return Readable.from([d.subarray(o.start || 0, o.end == null ? undefined : o.end + 1)], { objectMode: false });
  },
};
fs.promises = Object.fromEntries(['readFile', 'writeFile', 'appendFile', 'stat', 'lstat', 'readdir', 'mkdir', 'rm', 'rename', 'unlink', 'copyFile', 'access', 'chmod']
  .map(k => [k, async (...a) => fs[k + 'Sync'](...a)]));
export default fs;
