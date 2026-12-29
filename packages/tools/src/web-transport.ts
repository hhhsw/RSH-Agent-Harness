import { lookup } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { ToolExecutionError } from '@ah/core';

const special = new BlockList();
const globalV6 = new BlockList();
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) special.addSubnet(address, bits, 'ipv4');
for (const [address, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
] as const) special.addSubnet(address, bits, 'ipv6');
globalV6.addSubnet('2000::', 3, 'ipv6');

export interface PinnedWebTarget {
  readonly url: string;
  readonly address: string;
  readonly family: 4 | 6;
}

export interface WebResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: AsyncIterable<Uint8Array>;
  dispose(): void;
}

export type WebTransport = (target: PinnedWebTarget, signal: AbortSignal) => Promise<WebResponse>;
export type WebResolver = (hostname: string, signal: AbortSignal) => Promise<readonly string[]>;

export function addressFamily(address: string): 4 | 6 {
  const family = isIP(address);
  if (family === 4 && !special.check(address, 'ipv4')) return family;
  if (family === 6 && globalV6.check(address, 'ipv6') && !special.check(address, 'ipv6')) return family;
  throw new ToolExecutionError('NETWORK_ADDRESS_DENIED', 'Network target must resolve exclusively to public addresses');
}

// 对不支持取消的异步操作先结束等待。如果结果随后到达，交给调用方提供的清理回调。
export function withSignal<T>(operation: () => Promise<T>, signal: AbortSignal, discard?: (value: T) => void): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return operation();
    }).then(value => {
      if (signal.aborted) {
        reject(signal.reason);
        discard?.(value);
      } else {
        resolve(value);
      }
    }, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    }).catch(() => undefined);
  });
}

export const systemResolve: WebResolver = async hostname => {
  const addresses = await lookup(hostname, { all: true });
  return addresses.map(result => result.address);
};

// 连接使用已检查的 IP 地址，同时保留 URL 主机名参与 TLS 验证。
export const requestPinnedHttps: WebTransport = (target, signal) => new Promise((resolve, reject) => {
  const outgoing = request(target.url, {
    method: 'GET',
    signal,
    agent: false,
    family: target.family,
    rejectUnauthorized: true,
    lookup(_hostname, options, reply) {
      if (options.all) reply(null, [{ address: target.address, family: target.family }]);
      else reply(null, target.address, target.family);
    },
    headers: { accept: 'text/plain, text/html, application/json', 'accept-encoding': 'identity' },
  }, response => {
    // Preserve the response error for the async iterator without an unhandled socket event.
    response.on('error', () => undefined);
    resolve({
      status: response.statusCode ?? 0,
      headers: response.headers,
      body: response,
      dispose() { response.destroy(); },
    });
  });
  outgoing.on('error', reject);
  outgoing.end();
});
