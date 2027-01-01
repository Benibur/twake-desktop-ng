// Single instance of the app on Linux, in place of Electron's lock (app.requestSingleInstanceLock) there.
// Electron's lock on Linux (Chromium's ProcessSingleton) lost the running instance twice on the Ubuntu VM
// (2026-12-24: two instances, two tray icons): a new launch that cannot reach the running instance's socket does not
// recognise it as the same program (Chromium compares the executable name with "chrome") and takes the lock at once,
// and an instance that quits deletes the lock files whoever owns them. The running instance is then left without a
// lock and every later launch starts another one.
// Here: one Unix socket per data folder in $XDG_RUNTIME_DIR (private to the user, emptied at logout), else in the data
// folder (0700). The running instance listens on it; a new launch connects, sends its command line (handled like
// Electron's 'second-instance') and exits. Only the owner removes the socket (compared by inode), and a socket nobody
// listens on (crash) is recognised by the refused connection and replaced.
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';

export type InstanceRole = 'primary' | 'forwarded';
export interface InstanceGuard {
  role: InstanceRole;
  // Why the guard is not effective (role primary without socket), or why the forward was given up.
  note: string | null;
  // Stops listening and removes the socket if it is still ours (synchronous: usable in process.on('exit')).
  release: () => void;
}
export interface ClaimOptions {
  // Delay for the running instance to acknowledge a forwarded command line.
  timeoutMs?: number;
  log?: (event: string, data: Record<string, unknown>) => void;
}

const MAX_MESSAGE = 256 * 1024;
const SOCKET_PATH_MAX = 107; // sun_path (108 bytes) with its final NUL

export function instanceSocketPath(userData: string, runtimeDir: string | null = process.env.XDG_RUNTIME_DIR || null): string {
  const id = crypto.createHash('sha256').update(path.resolve(userData)).digest('hex').slice(0, 16);
  if (runtimeDir && isDirectory(runtimeDir)) return path.join(runtimeDir, `twake-desktop-ng-${id}.sock`);
  return path.join(userData, 'instance.sock');
}

// Becomes the running instance (role primary: `onMessage` then receives the command line of every later launch) or
// hands `argv` over to the running one (role forwarded: the caller exits).
export async function claimInstance(socketPath: string, argv: string[], onMessage: (argv: string[]) => void, opts: ClaimOptions = {}): Promise<InstanceGuard> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const log = opts.log ?? (() => {});
  if (Buffer.byteLength(socketPath) > SOCKET_PATH_MAX) return unguarded(`socket path too long: ${socketPath}`);
  const message = JSON.stringify({ argv }) + '\n';
  for (let attempt = 0; attempt < 5; attempt++) {
    const sent = await forward(socketPath, message, timeoutMs);
    if (sent === 'sent') return { role: 'forwarded', note: null, release: () => {} };
    if (sent === 'timeout') return { role: 'forwarded', note: 'the running instance did not answer', release: () => {} };
    if (sent === 'refused') {
      // Nobody listens (the owner crashed): replace it.
      log('instance-stale-socket', { socket: socketPath });
      fs.rmSync(socketPath, { force: true });
    }
    try {
      const guard = await listen(socketPath, onMessage, log);
      if (guard) return guard;
    } catch (e) {
      return unguarded(`cannot listen on ${socketPath}: ${String(e)}`);
    }
    // Another launch published its socket first: hand over to it.
  }
  return unguarded(`no stable instance socket at ${socketPath}`);
}

function unguarded(note: string): InstanceGuard {
  return { role: 'primary', note, release: () => {} };
}

type ForwardResult = 'sent' | 'absent' | 'refused' | 'timeout';

function forward(socketPath: string, message: string, timeoutMs: number): Promise<ForwardResult> {
  return new Promise(resolve => {
    let reply = '';
    let done = false;
    const finish = (r: ForwardResult) => { if (done) return; done = true; clearTimeout(timer); sock.destroy(); resolve(r); };
    const sock = net.connect(socketPath);
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    sock.setEncoding('utf8');
    sock.on('connect', () => sock.write(message));
    sock.on('data', (d: string) => { reply += d; if (reply.includes('\n')) finish(reply.startsWith('ok') ? 'sent' : 'timeout'); });
    sock.on('end', () => finish(reply.startsWith('ok') ? 'sent' : 'timeout'));
    sock.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ECONNREFUSED' || e.code === 'ENOTSOCK') finish('refused');
      else finish('absent');
    });
  });
}

// Listens on a socket of our own, then publishes it under `socketPath` with link(2), which fails if the path exists:
// of two launches at the same moment, exactly one publishes. Returns null if the path was taken meanwhile.
async function listen(socketPath: string, onMessage: (argv: string[]) => void, log: NonNullable<ClaimOptions['log']>): Promise<InstanceGuard | null> {
  const own = `${socketPath}.${process.pid}`;
  fs.rmSync(own, { force: true });
  const server = net.createServer(conn => serve(conn, onMessage, log));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(own, () => { server.off('error', reject); resolve(); });
  });
  server.unref(); // the instance stays alive for its windows and tray, not for this socket
  try {
    fs.linkSync(own, socketPath);
  } catch (e) {
    server.close();
    fs.rmSync(own, { force: true });
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') return null;
    throw e;
  }
  const ino = fs.statSync(socketPath).ino;
  fs.rmSync(own, { force: true }); // closing a Node server unlinks its path: it must not be the published one
  let released = false;
  return {
    role: 'primary', note: null,
    release: () => {
      if (released) return;
      released = true;
      server.close();
      try { if (fs.statSync(socketPath).ino === ino) fs.rmSync(socketPath, { force: true }); } catch { /* already gone */ }
    },
  };
}

function serve(conn: net.Socket, onMessage: (argv: string[]) => void, log: NonNullable<ClaimOptions['log']>) {
  let buf = '';
  conn.setEncoding('utf8');
  conn.setTimeout(5000, () => conn.destroy());
  conn.on('error', () => conn.destroy());
  conn.on('data', (d: string) => {
    buf += d;
    if (buf.length > MAX_MESSAGE) { conn.destroy(); return; }
    const nl = buf.indexOf('\n');
    if (nl < 0) return;
    let argv: unknown = null;
    try { argv = (JSON.parse(buf.slice(0, nl)) as { argv?: unknown }).argv; } catch { /* invalid message */ }
    if (!Array.isArray(argv) || !argv.every(a => typeof a === 'string')) { log('instance-bad-message', {}); conn.destroy(); return; }
    conn.end('ok\n');
    onMessage(argv);
  });
}

function isDirectory(p: string): boolean {
  try { return fs.statSync(p).isDirectory(); } catch { return false; }
}
