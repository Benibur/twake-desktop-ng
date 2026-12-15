// Public entry of the service client (bundled as dist/main/service-client.cjs for scripts and tests).
export { ServiceClient, RpcError } from './client';
export { SocketTransport } from './transport';
export type { Transport, Channel } from './transport';
export * from './contract';
