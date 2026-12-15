// Typed JSON-RPC 2.0 client for the sync service. Runs in the Electron main process only: the
// renderers reach it through the preload bridge (whitelisted methods). Two connections: one for
// requests, one dedicated to `subscribe` (events), both re-opened automatically.
import { EventEmitter } from 'node:events';
import type { Channel, Transport } from './transport';
import type { MethodName, ParamsOf, ResultOf, ServiceEvent } from './contract';

export class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = 'RpcError';
  }
}

interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }

export interface ClientOptions {
  requestTimeoutMs?: number;
  /** Delay between reconnection attempts of the event stream. */
  reconnectMs?: number;
}

export interface ServiceClientEvents {
  event: [ServiceEvent];
  /** Event stream (re)connected or lost. */
  connection: [boolean];
}

export class ServiceClient extends EventEmitter<ServiceClientEvents> {
  private req?: Promise<Channel>;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private sub?: Channel;
  private running = false;
  private reconnectTimer?: NodeJS.Timeout;
  connected = false;
  /** Highest activity id received through the event stream. */
  lastActivityId?: number;
  private readonly requestTimeoutMs: number;
  private readonly reconnectMs: number;

  constructor(readonly transport: Transport, opts: ClientOptions = {}) {
    super();
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 10000;
    this.reconnectMs = opts.reconnectMs ?? 1000;
  }

  /** Calls a method. Rejects with RpcError (service error) or Error (transport). */
  async call<M extends MethodName>(method: M, params?: ParamsOf<M>): Promise<ResultOf<M>> {
    const ch = await this.requestChannel();
    const id = this.nextId++;
    return new Promise<ResultOf<M>>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      ch.send({ jsonrpc: '2.0', id, method, params: params ?? {} });
    });
  }

  private requestChannel(): Promise<Channel> {
    if (!this.req) {
      const p = this.transport.open().then(ch => {
        ch.onMessage(m => this.onResponse(m as RpcResponse));
        ch.onClose(err => {
          if (this.req === p) this.req = undefined;
          for (const [id, pd] of this.pending) {
            clearTimeout(pd.timer);
            pd.reject(err ?? new Error('service connection closed'));
            this.pending.delete(id);
          }
        });
        return ch;
      });
      p.catch(() => { if (this.req === p) this.req = undefined; });
      this.req = p;
    }
    return this.req;
  }

  private onResponse(m: RpcResponse) {
    if (typeof m?.id !== 'number') return;
    const pd = this.pending.get(m.id);
    if (!pd) return;
    clearTimeout(pd.timer);
    this.pending.delete(m.id);
    if (m.error) pd.reject(new RpcError(m.error.code, m.error.message, m.error.data));
    else pd.resolve(m.result);
  }

  /** Opens the event stream and keeps it open (reconnects) until stop(). */
  start() {
    if (this.running) return;
    this.running = true;
    void this.subscribe();
  }

  stop() {
    this.running = false;
    clearTimeout(this.reconnectTimer);
    this.sub?.close();
    this.sub = undefined;
    void this.req?.then(ch => ch.close()).catch(() => {});
    this.req = undefined;
  }

  private async subscribe() {
    if (!this.running) return;
    try {
      const ch = await this.transport.open();
      if (!this.running) { ch.close(); return; }
      this.sub = ch;
      ch.onMessage(raw => {
        const m = raw as RpcNotification & RpcResponse;
        if (m.method === 'event' && m.params) {
          const ev = m.params as ServiceEvent;
          if (ev.type === 'activity') this.lastActivityId = Math.max(this.lastActivityId ?? 0, ev.entry.id);
          this.emit('event', ev);
        }
        else if (m.id === 0 && m.result) this.setConnected(true);
      });
      ch.onClose(() => {
        this.sub = undefined;
        this.setConnected(false);
        this.scheduleReconnect();
      });
      // After a reconnection, resume after the last entry seen: nothing is lost (twake-sync replays
      // the activity table from after_id).
      ch.send({ jsonrpc: '2.0', id: 0, method: 'subscribe', params: this.lastActivityId !== undefined ? { after_id: this.lastActivityId } : {} });
    } catch {
      this.setConnected(false);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect() {
    if (!this.running) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => void this.subscribe(), this.reconnectMs);
  }

  private setConnected(v: boolean) {
    if (this.connected === v) return;
    this.connected = v;
    this.emit('connection', v);
  }
}

interface RpcResponse { id?: number; result?: unknown; error?: { code: number; message: string; data?: unknown } }
interface RpcNotification { method?: string; params?: unknown }
