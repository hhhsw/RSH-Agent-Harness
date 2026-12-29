import { request as plainRequest } from 'node:http';
import { request as secureRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { publicAddressFamily, systemResolve, withSignal } from '@ah/tools';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REQUEST_BYTES = 128 * 1024;

export function parseEndpoint(input: string, allowLoopback: boolean): URL {
  const url = new URL(input);
  const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]';
  if ((url.protocol !== 'https:' && !(allowLoopback && loopback && url.protocol === 'http:')) ||
    url.username || url.password || url.search || url.hash) {
    throw new Error('MCP endpoint must be HTTPS with no embedded credentials, query or fragment');
  }
  return url;
}

// 所有协议请求限定为配置中的同一地址，并用宿主提供的凭据覆盖 SDK 请求头。
export function endpointFetch(endpoint: URL, allowLoopback: boolean, token?: string) {
  return async (input: URL | string, init?: RequestInit): Promise<Response> => {
    if (new URL(input).href !== endpoint.href) throw new Error('MCP request attempted an unconfigured endpoint');
    const method = init?.method ?? 'GET';
    if (!['GET', 'POST', 'DELETE'].includes(method)) throw new Error('Unsupported MCP HTTP method');
    const headers = new Headers(init?.headers);
    headers.delete('authorization');
    if (token) headers.set('authorization', `Bearer ${token}`);
    headers.set('accept-encoding', 'identity');
    const body = init?.body;
    if (body != null && (typeof body !== 'string' || Buffer.byteLength(body) > MAX_REQUEST_BYTES)) {
      throw new Error('MCP HTTP request exceeds its size limit');
    }

    const signal = init?.signal ?? new AbortController().signal;
    const hostname = endpoint.hostname.replace(/^\[|\]$/g, '');
    const literalLoopback = hostname === '127.0.0.1' || hostname === '::1';
    const addresses = isIP(hostname) ? [hostname] : await withSignal(() => systemResolve(hostname, signal), signal);
    if (!addresses.length) throw new Error('MCP endpoint did not resolve');
    // 先检查所有解析结果，再把本次连接固定到已检查的地址，避免连接阶段再次解析域名。
    const families = addresses.map(address => allowLoopback && literalLoopback
      ? isIP(address) as 4 | 6 : publicAddressFamily(address));
    const address = addresses[0];
    const family = families[0];
    const request = endpoint.protocol === 'https:' ? secureRequest : plainRequest;
    return new Promise((resolve, reject) => {
      const outgoing = request(endpoint, {
        method, headers: Object.fromEntries(headers), signal, agent: false, family,
        lookup(_hostname, options, reply) {
          if (options.all) reply(null, [{ address, family }]);
          else reply(null, address, family);
        },
      }, incoming => {
        incoming.on('error', () => undefined);
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400 || incoming.headers['content-encoding'] &&
            incoming.headers['content-encoding'] !== 'identity') {
          incoming.destroy();
          reject(new Error('MCP HTTP redirect or encoding is unsupported'));
          return;
        }
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (value !== undefined) responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
        }
        if (status === 202 || status === 204 || status === 205) {
          incoming.resume();
          resolve(new Response(null, { status, headers: responseHeaders }));
          return;
        }
        // 协议响应可能以流返回。按实际收到的字节限制体积，并在迭代结束时关闭底层流。
        let bytes = 0;
        const limited = Readable.from((async function* () {
          try {
            for await (const chunk of incoming) {
              bytes += chunk.length;
              if (bytes > MAX_RESPONSE_BYTES) throw new Error('MCP HTTP response exceeds its size limit');
              yield chunk;
            }
          } finally {
            incoming.destroy();
          }
        })());
        resolve(new Response(Readable.toWeb(limited) as ReadableStream<Uint8Array>, { status, headers: responseHeaders }));
      });
      outgoing.on('error', reject);
      outgoing.end(body);
    });
  };
}
