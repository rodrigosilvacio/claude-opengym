/* Where the server runs (this fork's Supabase port, docs/SUPABASE.md).
 *
 * On Node (Docker, tests) there is one long-lived process, so memory, timers and "send this in the
 * background" are what they always were: every function here is the plain thing it replaces.
 *
 * On Supabase the same code runs in edge functions: several short-lived isolates that share one
 * Postgres. There, supabase/edge/runtime.js installs a host (globalThis.__OPENGYM_HOST__) before
 * this module is loaded, and
 *   every()    registers a job the pg_cron tick runs, instead of a timer in each isolate
 *   map()      is a Map stored with the rest of the data, so every isolate sees it
 *   after()    waits for the request's changes to be committed, so a replayed request sends once
 *   tx()       changes data from background work as its own transaction
 *   onReload() is told when another isolate changed a file this one keeps in memory */
const node = {
  edge: false,
  every(ms, fn) { const t = setInterval(fn, ms); t.unref?.(); return t; },
  map: () => new Map(),
  after: fn => fn(),
  tx: fn => fn(),
  onReload() {},
  timer: null,
};
export const host = globalThis.__OPENGYM_HOST__ || node;
