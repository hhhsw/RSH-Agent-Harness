import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createWebToolSource } from '../../packages/tools/dist/index.js';
import { requestPinnedHttps } from '../../packages/tools/dist/web-transport.js';
import { createWorkspacePolicy } from '../../packages/workspace/dist/index.js';

const PUBLIC_IPV4 = '93.184.216.34';
const PUBLIC_IPV6 = '2606:4700:4700::1111';
const START = 'https://documents.example';
const SECOND = 'https://repository.example';
const allow = async () => ({ kind: 'approve', allowed: true });

function response(text = 'synthetic website', options = {}) {
  return {
    status: options.status ?? 200,
    headers: options.headers ?? { 'content-type': 'text/plain; charset=utf-8' },
    body: (async function* () { yield Buffer.from(text); })(),
    dispose: options.dispose ?? (() => {}),
  };
}

async function openSource(t, options, approval = allow) {
  const root = await mkdtemp(join(tmpdir(), 'ah-web-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const interaction = approval ? { request: approval } : undefined;
  const policy = await createWorkspacePolicy({ root, interaction });
  const source = createWebToolSource(policy, options);
  t.after(() => source.dispose());
  const context = {
    principal: 'local', scopeId: root, sessionId: 'test', turnId: 'test-turn', callId: 'test-call',
    signal: new AbortController().signal,
  };
  return {
    source, context,
    tools: new Map((await source.list(context.signal)).map(tool => [tool.name, tool])),
  };
}

test('network tools stay disabled until the host declares their origin and provider', async t => {
  const empty = await openSource(t, {});
  assert.deepEqual([...empty.tools.keys()], []);
  assert.ok(empty.source.unavailable.web_fetch);
  assert.ok(empty.source.unavailable.web_search);
  const fetchOnly = await openSource(t, {
    allowedOrigins: [START],
    search: { origin: SECOND, buildUrl: () => SECOND, decode: () => [] },
  });
  assert.deepEqual([...fetchOnly.tools.keys()], ['web_fetch']);
  assert.ok(fetchOnly.source.unavailable.web_search);
});

test('configured network origins reject unsupported URLs, private answers and mixed DNS results', async t => {
  let requests = 0;
  let approvals = 0;
  const responses = new Map([
    ['loopback.example', ['127.0.0.1']],
    ['private.example', ['10.12.0.1']],
    ['local.example', ['169.254.169.254']],
    ['shared.example', ['100.64.0.1']],
    ['mapped.example', ['::ffff:7f00:1']],
    ['mixed.example', [PUBLIC_IPV4, 'fd00::1']],
    ['documentation.example', ['2001:db8::1']],
  ]);
  const { tools, context } = await openSource(t, {
    allowedOrigins: [START, 'https://127.0.0.1', 'https://[::1]', ...[...responses.keys()].map(host => `https://${host}`)],
    resolve: async host => responses.get(host) ?? [PUBLIC_IPV4],
    request: async () => { requests += 1; return response(); },
  }, async () => { approvals += 1; return allow(); });
  const fetch = tools.get('web_fetch');
  for (const url of ['http://documents.example', 'https://user:secret@documents.example', `${START}/#fragment`]) {
    await assert.rejects(fetch.execute({ url }, context), { code: 'NETWORK_URL_DENIED' });
  }
  await assert.rejects(fetch.execute({ url: SECOND }, context), { code: 'NETWORK_ORIGIN_DENIED' });
  for (const url of ['https://0x7f000001', 'https://[::1]', ...[...responses.keys()].map(host => `https://${host}`)]) {
    await assert.rejects(fetch.execute({ url }, context), { code: 'NETWORK_ADDRESS_DENIED' });
  }
  assert.equal(approvals, 0);
  assert.equal(requests, 0);
});

// 重定向目的地另走来源和 DNS 校验，并把确切的 GET 与它自己的批准绑定。
test('every redirect requires a fresh origin and DNS check before an exact approved GET', async t => {
  const approvals = [];
  const requests = [];
  let closed = 0;
  const { tools, context } = await openSource(t, {
    allowedOrigins: [START, SECOND],
    resolve: async host => host === 'documents.example' ? [PUBLIC_IPV4] : [PUBLIC_IPV6],
    request: async target => {
      requests.push(target);
      const dispose = () => { closed += 1; };
      if (requests.length === 1) return response('', {
        status: 307, headers: { location: `${SECOND}/readme` }, dispose,
      });
      return response('public documentation', { dispose });
    },
  }, async request => { approvals.push(request); return allow(); });
  const result = await tools.get('web_fetch').execute({ url: `${START}/start` }, context);
  assert.deepEqual(result, {
    url: `${SECOND}/readme`, text: 'public documentation', trust: 'external', truncated: false,
  });
  assert.deepEqual(requests, [
    { url: `${START}/start`, address: PUBLIC_IPV4, family: 4 },
    { url: `${SECOND}/readme`, address: PUBLIC_IPV6, family: 6 },
  ]);
  assert.ok(requests.every(Object.isFrozen));
  assert.equal(approvals.length, 2);
  assert.notEqual(approvals[0].actionDigest, approvals[1].actionDigest);
  assert.match(approvals[1].summary, /repository\.example\/readme/u);
  assert.equal(closed, 2);
});

test('redirects cannot rebind an allowed origin to a private address or leave its configured scope', async t => {
  let lookups = 0;
  let calls = 0;
  const changed = await openSource(t, {
    allowedOrigins: [START],
    resolve: async () => ++lookups === 1 ? [PUBLIC_IPV4] : ['192.168.0.1'],
    request: async () => {
      calls += 1;
      return response('', { status: 302, headers: { location: '/moved' } });
    },
  });
  await assert.rejects(changed.tools.get('web_fetch').execute({ url: START }, changed.context), {
    code: 'NETWORK_ADDRESS_DENIED',
  });
  assert.equal(calls, 1);
  const outside = await openSource(t, {
    allowedOrigins: [START],
    resolve: async () => [PUBLIC_IPV4],
    request: async () => response('', { status: 302, headers: { location: SECOND } }),
  });
  await assert.rejects(outside.tools.get('web_fetch').execute({ url: START }, outside.context), {
    code: 'NETWORK_ORIGIN_DENIED',
  });
});

test('a search provider sends the literal query only after approval', async t => {
  const queries = [];
  const search = {
    origin: START,
    buildUrl: (query, limit) => `${START}/search?q=${encodeURIComponent(query)}&limit=${limit}`,
    decode: JSON.parse,
  };
  const options = {
    allowedOrigins: [START],
    search,
    resolve: async () => [PUBLIC_IPV4],
    request: async target => {
      queries.push(new URL(target.url).searchParams.get('q'));
      return response(JSON.stringify([{ title: 'Fixture', url: `${START}/document`, snippet: 'Sample' }]), {
        headers: { 'content-type': 'application/json' },
      });
    },
  };
  const denied = await openSource(t, options, null);
  await assert.rejects(denied.tools.get('web_search').execute({ query: '合成查询' }, denied.context), {
    code: 'APPROVAL_UNAVAILABLE',
  });
  assert.deepEqual(queries, []);
  const approved = await openSource(t, options, async request => {
    assert.ok(request.summary.includes('合成查询'));
    assert.deepEqual(queries, []);
    return allow();
  });
  const result = await approved.tools.get('web_search').execute({ query: '合成查询', limit: 1 }, approved.context);
  assert.deepEqual(queries, ['合成查询']);
  assert.deepEqual(result.results, [{ title: 'Fixture', url: `${START}/document`, snippet: 'Sample' }]);
  assert.equal(result.trust, 'external');
});

test('web responses are bounded, and cancellation or a deadline closes pending output', async t => {
  const common = { allowedOrigins: [START], resolve: async () => [PUBLIC_IPV4] };
  const large = await openSource(t, {
    ...common,
    request: async () => response('x'.repeat(300 * 1024)),
  });
  await assert.rejects(large.tools.get('web_fetch').execute({ url: START }, large.context), {
    code: 'NETWORK_RESPONSE_TOO_LARGE',
  });

  for (const reason of ['timeout', 'cancelled']) {
    await t.test(reason, async child => {
      const started = Promise.withResolvers();
      let closed = false;
      const { tools, context } = await openSource(child, {
        ...common,
        timeoutMs: reason === 'timeout' ? 30 : 1000,
        request: async () => ({
          ...response('', { dispose: () => { closed = true; } }),
          body: (async function* () {
            started.resolve();
            await delay(80);
            yield Buffer.from('late');
          })(),
        }),
      });
      const controller = new AbortController();
      const output = tools.get('web_fetch').execute({ url: START }, { ...context, signal: controller.signal });
      await started.promise;
      if (reason === 'cancelled') controller.abort();
      await assert.rejects(output, reason === 'timeout' ? { code: 'NETWORK_TIMEOUT' } : { name: 'AbortError' });
      assert.equal(closed, true);
    });
  }
});

// 假传输在取消结算后才返回；验证这次迟到的返回仍释放响应体。
test('a transport that responds after cancellation or timeout releases its late response', async t => {
  for (const reason of ['timeout', 'cancelled']) {
    await t.test(reason, async child => {
      const entered = Promise.withResolvers();
      const delayed = Promise.withResolvers();
      const closed = Promise.withResolvers();
      const { tools, context } = await openSource(child, {
        allowedOrigins: [START],
        resolve: async () => [PUBLIC_IPV4],
        timeoutMs: reason === 'timeout' ? 30 : 1000,
        request: async () => {
          entered.resolve();
          await delayed.promise;
          return response('late', { dispose: () => closed.resolve() });
        },
      });
      const controller = new AbortController();
      const pending = tools.get('web_fetch').execute({ url: START }, { ...context, signal: controller.signal });
      const rejection = assert.rejects(pending, reason === 'timeout' ? { code: 'NETWORK_TIMEOUT' } : { name: 'AbortError' });
      const delivery = delay(70).then(() => delayed.resolve());
      await entered.promise;
      if (reason === 'cancelled') controller.abort();
      await rejection;
      await delivery;
      await closed.promise;
    });
  }
});

test('the native HTTPS adapter preserves certificate checks and pins the selected address', async t => {
  const require = createRequire(import.meta.url);
  const https = require('node:https');
  const address = PUBLIC_IPV4;
  t.mock.method(https, 'request', (url, options, callback) => {
    assert.equal(url, `${START}/document`);
    assert.equal(options.method, 'GET');
    assert.equal(options.agent, false);
    assert.equal(options.rejectUnauthorized, true);
    const check = (error, value, family) => {
      assert.equal(error, null);
      assert.equal(value, address);
      assert.equal(family, 4);
    };
    options.lookup('documents.example', {}, check);
    options.lookup('documents.example', { all: true }, (error, addresses) => {
      assert.equal(error, null);
      assert.deepEqual(addresses, [{ address, family: 4 }]);
    });
    const outgoing = new EventEmitter();
    outgoing.end = () => callback(Object.assign(new EventEmitter(), {
      statusCode: 200, headers: {}, destroy() {},
    }));
    return outgoing;
  });
  const result = await requestPinnedHttps({
    url: `${START}/document`, address, family: 4,
  }, new AbortController().signal);
  assert.equal(result.status, 200);
  result.dispose();
});
