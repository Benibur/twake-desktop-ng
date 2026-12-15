// Transports for the service client. The client only needs a bidirectional channel of JSON
// messages; the default one is a line-delimited JSON stream over a local socket (Unix socket on
// Linux/macOS, named pipe on Windows: node's net.connect handles both). Another transport (XPC
// bridge for the macOS File Provider extension, in-memory for tests) only has to implement it.
import fs from 'node:fs';
import net from 'node:net';

export interface Channel {
  send(message: unknown): void;
  onMessage(cb: (message: unknown) => void): void;
  onClose(cb: (err?: Error) => void): void;
  close(): void;
}

export interface Transport {
  open(): Promise<Channel>;
  describe(): string;
}

/** Splits a byte stream into JSON lines. Exported for the mock server. */
export function lineDecoder(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  let buf = '';
  return chunk => {
    buf += chunk.toString();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (line) onLine(line);
    }
  };
}

export function socketChannel(sock: net.Socket): Channel {
  const msgCbs: ((m: unknown) => void)[] = [];
  const closeCbs: ((e?: Error) => void)[] = [];
  let closed = false;
  let lastErr: Error | undefined;
  sock.on('data', lineDecoder(line => {
    let msg: unknown;
    try { msg = JSON.parse(line); } catch { return; }
    msgCbs.forEach(cb => cb(msg));
  }));
  sock.on('error', e => { lastErr = e; });
  sock.on('close', () => { if (!closed) { closed = true; closeCbs.forEach(cb => cb(lastErr)); } });
  return {
    send: m => { if (!closed) sock.write(JSON.stringify(m) + '\n'); },
    onMessage: cb => { msgCbs.push(cb); },
    onClose: cb => { closeCbs.push(cb); },
    close: () => sock.destroy(),
  };
}

/** Endpoint to connect to: a socket path / pipe name, or `pipefile:<file>` = the pipe name written in that file by
 *  the Windows service (re-read at each connection: the name changes when the service restarts). */
export function resolveEndpoint(endpoint: string): string {
  if (!endpoint.startsWith('pipefile:')) return endpoint;
  const file = endpoint.slice('pipefile:'.length);
  try { return fs.readFileSync(file, 'utf8').trim(); } catch { throw Object.assign(new Error(`service not started (no ${file})`), { code: 'ENOENT' }); }
}

export class SocketTransport implements Transport {
  constructor(readonly path: string, private readonly connectTimeoutMs = 3000) {}
  describe() { return `socket:${this.path}`; }
  open(): Promise<Channel> {
    return new Promise((resolve, reject) => {
      let target: string;
      try { target = resolveEndpoint(this.path); } catch (e) { reject(e); return; }
      const sock = net.connect(target);
      const timer = setTimeout(() => { sock.destroy(); reject(new Error(`connect timeout: ${this.path}`)); }, this.connectTimeoutMs);
      sock.once('connect', () => { clearTimeout(timer); resolve(socketChannel(sock)); });
      sock.once('error', e => { clearTimeout(timer); reject(e); });
    });
  }
}
