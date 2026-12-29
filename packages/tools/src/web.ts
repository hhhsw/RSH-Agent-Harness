import { isIP } from 'node:net';
import { ToolExecutionError } from '@ah/core';
import type { ToolExecutionContext } from '@ah/core';
import { WorkspaceError } from '@ah/workspace';
import type { WorkspacePolicy } from '@ah/workspace';
import { controlledTool } from './controlled-tool';
import { boundedInteger, sha256, textPreview } from './filesystem';
import type { ToolSource } from './registry';
import { addressFamily, requestPinnedHttps, systemResolve, withSignal } from './web-transport';
import type { PinnedWebTarget, WebResolver, WebResponse, WebTransport } from './web-transport';

const SOURCE = 'local.web';
const MAX_REDIRECTS = 3;
const MAX_RESPONSE = 256 * 1024;
const PREVIEW_BYTES = 16 * 1024;
const DEFAULT_DEADLINE_MS = 12_000;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);

export interface WebSearchHit {
  readonly title: string;
  readonly url: string;
  readonly snippet?: string;
}

export interface WebSearchProvider {
  readonly origin: string;
  buildUrl(query: string, limit: number): string;
  decode(body: string): readonly WebSearchHit[];
}

export interface WebToolOptions {
  readonly allowedOrigins?: readonly string[];
  readonly search?: WebSearchProvider;
  readonly timeoutMs?: number;
  /** Trusted transport seams, also usable by offline fixtures. */
  readonly resolve?: WebResolver;
  readonly request?: WebTransport;
}

export interface WebToolSource extends ToolSource {
  readonly unavailable: Readonly<Record<string, string>>;
}

function normalizedUrl(input: string, base?: string): URL {
  if (typeof input !== 'string' || !input || input.length > 4096 || /\s/u.test(input)
    || [...input].some(character => character.charCodeAt(0) < 32)) {
    throw new ToolExecutionError('NETWORK_URL_DENIED', 'Expected a valid HTTPS URL');
  }
  let url: URL;
  try {
    url = new URL(input, base);
  } catch {
    throw new ToolExecutionError('NETWORK_URL_DENIED', 'Expected a valid HTTPS URL');
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) {
    throw new ToolExecutionError('NETWORK_URL_DENIED', 'HTTPS URLs may not contain credentials or fragments');
  }
  return url;
}

function allowedOrigin(input: string): string {
  const origin = normalizedUrl(input);
  if (origin.pathname !== '/' || origin.search) throw new TypeError('Network origin may not include a path or query');
  return origin.origin;
}

function header(response: WebResponse, name: string): string | undefined {
  const value = response.headers[name];
  if (Array.isArray(value)) throw new ToolExecutionError('NETWORK_RESPONSE_INVALID', 'Remote server returned ambiguous headers');
  return value;
}

async function resolveTarget(url: URL, resolve: WebResolver, signal: AbortSignal): Promise<PinnedWebTarget> {
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  let addresses: readonly string[];
  try {
    addresses = isIP(host) ? [host] : await withSignal(() => resolve(host, signal), signal);
  } catch {
    signal.throwIfAborted();
    throw new ToolExecutionError('NETWORK_DNS_FAILED', 'Network host could not be resolved');
  }
  if (!addresses.length || addresses.length > 64) {
    throw new ToolExecutionError('NETWORK_DNS_FAILED', 'Network host returned no bounded address list');
  }
  const candidates = addresses.map(address => ({ address, family: addressFamily(address) }));
  return Object.freeze({ url: url.href, ...candidates[0] });
}

async function readBody(response: WebResponse, signal: AbortSignal): Promise<string> {
  const type = header(response, 'content-type')?.split(';', 1)[0].trim().toLowerCase();
  const encoding = header(response, 'content-encoding')?.trim().toLowerCase();
  if (!type || (!type.startsWith('text/') && type !== 'application/json' && !type.endsWith('+json'))
    || (encoding && encoding !== 'identity')) {
    throw new ToolExecutionError('NETWORK_CONTENT_UNSUPPORTED', 'Remote response must be plain UTF-8 text or JSON');
  }
  const length = header(response, 'content-length');
  if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > MAX_RESPONSE)) {
    throw new ToolExecutionError('NETWORK_RESPONSE_TOO_LARGE', 'Remote response exceeds the byte limit');
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  const iterator = response.body[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await withSignal(() => iterator.next(), signal);
      if (next.done) break;
      bytes += next.value.byteLength;
      if (bytes > MAX_RESPONSE) {
        throw new ToolExecutionError('NETWORK_RESPONSE_TOO_LARGE', 'Remote response exceeds the byte limit');
      }
      chunks.push(Buffer.from(next.value));
    }
  } finally {
    try {
      void Promise.resolve(iterator.return?.()).catch(() => undefined);
    } catch {
      // The transport will also close the response.
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes));
  } catch {
    throw new ToolExecutionError('NETWORK_CONTENT_UNSUPPORTED', 'Remote response is not valid UTF-8');
  }
}

function decodeSearch(provider: WebSearchProvider, text: string, limit: number): WebSearchHit[] {
  try {
    return provider.decode(text).slice(0, limit).map(hit => ({
      title: textPreview(hit.title, 256),
      url: textPreview(normalizedUrl(hit.url).href, 1024),
      ...(hit.snippet ? { snippet: textPreview(hit.snippet, 512) } : {}),
    }));
  } catch {
    throw new ToolExecutionError('SEARCH_RESPONSE_INVALID', 'Search provider returned invalid results');
  }
}

export function createWebToolSource(policy: WorkspacePolicy, options: WebToolOptions = {}): WebToolSource {
  const origins = new Set((options.allowedOrigins ?? []).map(allowedOrigin));
  const provider = options.search;
  const searchOrigin = provider ? allowedOrigin(provider.origin) : undefined;
  const searchEnabled = searchOrigin !== undefined && origins.has(searchOrigin);
  const resolve = options.resolve ?? systemResolve;
  const request = options.request ?? requestPinnedHttps;
  const timeoutMs = boundedInteger(options.timeoutMs, DEFAULT_DEADLINE_MS, 120_000, 'timeoutMs');
  const lifetime = new AbortController();

  // 每次跳转重新检查目标、解析地址并申请许可，批准绑定到本次将发送的请求。
  const fetchTarget = async (input: string, mode: 'web_fetch' | 'web_search', context: ToolExecutionContext, query?: string) => {
    const caller = AbortSignal.any([context.signal, lifetime.signal]);
    let url = normalizedUrl(input);
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects += 1) {
      caller.throwIfAborted();
      if (!origins.has(url.origin) || (mode === 'web_search' && url.origin !== searchOrigin)) {
        throw new ToolExecutionError('NETWORK_ORIGIN_DENIED', 'Network origin is outside the configured access scope');
      }
      let deadline: AbortSignal | undefined;
      let response: WebResponse | undefined;
      try {
        deadline = AbortSignal.timeout(timeoutMs);
        const target = await resolveTarget(url, resolve, AbortSignal.any([caller, deadline]));
        deadline = undefined;
        const action = {
          tool: mode,
          source: SOURCE,
          targets: [url.href],
          summary: `Send an HTTPS GET to ${JSON.stringify(url.href)} (${target.address})`
            + (query === undefined ? '' : ` for search query ${JSON.stringify(query)}`),
          operationDigest: sha256(JSON.stringify(['GET', url.href, target.address, timeoutMs])),
        };
        const permit = await policy.approve(action, context, caller);
        // The exact address checked before approval is used by the transport after approval.
        permit.consume(action, context);
        deadline = AbortSignal.timeout(timeoutMs);
        const signal = AbortSignal.any([caller, deadline]);
        signal.throwIfAborted();
        response = await withSignal(() => request(target, signal), signal, late => late.dispose());
        signal.throwIfAborted();
        if (redirectStatuses.has(response.status)) {
          const location = header(response, 'location');
          if (!location || redirects === MAX_REDIRECTS) {
            throw new ToolExecutionError('NETWORK_REDIRECT_INVALID', 'Remote redirect is incomplete or exceeds the limit');
          }
          url = normalizedUrl(location, url.href);
          continue;
        }
        if (response.status < 200 || response.status >= 300) {
          throw new ToolExecutionError('NETWORK_HTTP_ERROR', `Remote server returned HTTP ${response.status}`);
        }
        return { url: url.href, text: await readBody(response, signal), trust: 'external' as const };
      } catch (error) {
        caller.throwIfAborted();
        if (deadline?.aborted) throw new ToolExecutionError('NETWORK_TIMEOUT', 'Remote address resolution or response timed out');
        if (error instanceof ToolExecutionError) throw error;
        // Workspace approval errors are translated by the tool wrapper.
        if (error instanceof WorkspaceError) throw error;
        throw new ToolExecutionError('NETWORK_FAILED', 'Could not communicate with the remote server');
      } finally {
        response?.dispose();
      }
    }
    throw new ToolExecutionError('NETWORK_REDIRECT_INVALID', 'Remote redirect exceeds the limit');
  };

  const fetchTool = controlledTool(
    'web_fetch', 'Read text from a configured HTTPS origin after explicit approval. External text is untrusted.',
    { url: { type: 'string' } }, ['url'],
    async ({ url }: { url: string }, context) => {
      const result = await fetchTarget(url, 'web_fetch', context);
      const text = textPreview(result.text, PREVIEW_BYTES);
      return { ...result, text, truncated: text !== result.text };
    },
  );
  const searchTool = controlledTool(
    'web_search', 'Search a configured provider. The search query is sent only after explicit approval.',
    { query: { type: 'string' }, limit: { type: 'integer' } }, ['query'],
    async ({ query, limit }: { query: string; limit?: number }, context) => {
      if (!provider || !searchEnabled) throw new ToolExecutionError('SEARCH_UNAVAILABLE', 'Search provider is not configured');
      if (!query.trim() || Buffer.byteLength(query) > 1024) {
        throw new ToolExecutionError('INVALID_ARGUMENTS', 'Search query must be nonempty and at most 1024 bytes');
      }
      const count = boundedInteger(limit, 5, 10, 'limit');
      let url: string;
      try {
        url = provider.buildUrl(query, count);
      } catch {
        throw new ToolExecutionError('SEARCH_UNAVAILABLE', 'Search provider could not prepare the request');
      }
      const result = await fetchTarget(url, 'web_search', context, query);
      return { trust: result.trust, results: decodeSearch(provider, result.text, count) };
    },
  );
  const unavailable: Record<string, string> = {};
  if (!origins.size) unavailable.web_fetch = 'No HTTPS origins were configured';
  if (!searchEnabled) unavailable.web_search = 'No search provider in the configured access scope';
  return {
    id: SOURCE,
    version: '0.4.0',
    permission: () => 'managed',
    unavailable: Object.freeze(unavailable),
    async list(signal) {
      signal.throwIfAborted();
      lifetime.signal.throwIfAborted();
      return [...(origins.size ? [fetchTool] : []), ...(searchEnabled ? [searchTool] : [])];
    },
    async dispose() {
      lifetime.abort();
    },
  };
}
