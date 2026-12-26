/* What an edge function has no equivalent of: child processes (the Coach's Claude and Codex
 * runtimes; its HTTP providers are what runs here) and undici's own agents (fetch is built in). */
const no = what => () => { throw Object.assign(new Error(what + ' is not available on Supabase'), { code: 'ENOENT' }); };
export const spawn = no('starting a program');
export const execFile = spawn, exec = spawn, fork = spawn;
export const spawnSync = () => ({ status: 1, stdout: '', stderr: '', error: new Error('starting a program is not available on Supabase') });
export const execFileSync = spawn, execSync = spawn;
export class Agent { close() {} destroy() {} }
export const ProxyAgent = Agent;
export const fetch = (...a) => globalThis.fetch(...a);
export class StreamableHTTPServerTransport {}
export default { spawn, spawnSync, execFile, exec, fork, execFileSync, execSync, Agent, ProxyAgent, fetch };
