/* node:http for the API on Supabase: createServer hands its handler to main.js instead of
 * listening, and a request and a response are the few parts of node's that the API uses. */
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';

export let handler = null;
const http = {
  createServer(fn) {
    handler = fn;
    const s = new EventEmitter();
    s.listen = () => s; s.address = () => ({ port: 443 }); s.close = cb => cb?.();
    return s;
  },
  request() { throw new Error('plain http is not available here'); },
  get() { throw new Error('plain http is not available here'); },
  Agent: class {}, STATUS_CODES: {}, METHODS: [],
};
export default http;

/** An IncomingMessage over a body that is already here. */
export function makeReq({ method, url, headers, body, ip }) {
  const req = Readable.from(body?.length ? [body] : [], { objectMode: false });
  return Object.assign(req, {
    method, url, headers, httpVersion: '1.1', complete: true, aborted: false,
    socket: { remoteAddress: ip || '', encrypted: true, destroy() {}, setTimeout() {} },
    setTimeout() {},
  });
}

/** A ServerResponse that collects the answer. `done` resolves with { status, headers, body, object }. */
export class Res extends EventEmitter {
  constructor() {
    super();
    this.statusCode = 200; this.h = new Map(); this.parts = [];
    this.headersSent = false; this.writableEnded = false; this.object = null;
    this.done = new Promise(r => { this.finish = r; });
  }
  setHeader(k, v) { this.h.set(k.toLowerCase(), v); return this; }
  getHeader(k) { return this.h.get(k.toLowerCase()); }
  removeHeader(k) { this.h.delete(k.toLowerCase()); }
  hasHeader(k) { return this.h.has(k.toLowerCase()); }
  writeHead(status, a, b) {
    this.statusCode = status;
    for (const [k, v] of Object.entries((typeof a === 'object' ? a : b) || {})) if (v !== undefined) this.setHeader(k, v);
    this.headersSent = true;
    return this;
  }
  flushHeaders() { this.headersSent = true; }
  write(c) { this.headersSent = true; this.parts.push(typeof c === 'string' ? Buffer.from(c) : Buffer.from(c)); return true; }
  end(c) {
    if (this.writableEnded) return this;
    if (c != null && typeof c !== 'function') this.write(c);
    this.headersSent = this.writableEnded = true;
    this.finish({ status: this.statusCode, headers: this.h, body: Buffer.concat(this.parts), object: this.object });
    queueMicrotask(() => { this.emit('finish'); this.emit('close'); });
    return this;
  }
  destroy() { this.end(); }
  /** The bytes of a stored file, streamed from Storage once the transaction is done. */
  sendObject(path) { this.object = path; this.end(); }
}
