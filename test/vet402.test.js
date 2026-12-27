import test, { beforeEach } from 'node:test';
import assert from 'node:assert';
import { checkBeforePay, resetVet402Cache, Vet402BlockError } from '../src/vet402.js';
import { paidFetch, receipts, spentAtomic } from '../src/pay.js';

beforeEach(() => {
  resetVet402Cache();
});

// Any 32 byte value works. This wallet never holds funds and the test never reaches a seller.
const TEST_KEY = '0x' + '11'.repeat(32);
const VET_BASE = 'https://vet402.test/api/v1';
const VET_KEY = 'test-key';

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function envWith(base = VET_BASE) {
  return { VET402_API_KEY: VET_KEY, VET402_BASE_URL: base };
}

function assertBearer(init) {
  assert.equal(new Headers(init?.headers).get('authorization'), `Bearer ${VET_KEY}`);
}

test('no key: fetch is not called', async () => {
  let called = false;
  const fetchFn = async () => { called = true; throw new Error('fetch called'); };
  const absent = await checkBeforePay('https://seller.example/no-key', 'GET', {}, fetchFn);
  const blank = await checkBeforePay('https://seller.example/blank-key', 'GET', { VET402_API_KEY: '   ' }, fetchFn);
  assert.deepEqual(absent, { checked: false });
  assert.deepEqual(blank, { checked: false });
  assert.equal(called, false);
});

test('ALLOW, WARN, and BLOCK are returned with role=payer and a bearer token', async () => {
  for (const recommendation of ['ALLOW', 'WARN', 'BLOCK']) {
    const seller = `https://seller.example/${recommendation}`;
    const id = `res_${recommendation.toLowerCase()}`;
    const calls = [];
    const fetchFn = async (url, init) => {
      calls.push({ url, init });
      assertBearer(init);
      assert.ok(init?.signal);
      if (url.includes('/resolve?')) {
        assert.equal(url, `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
        return json({ resource: { resource_id: id } });
      }
      assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer&network=eip155%3A42220`);
      return json({ recommendation });
    };
    const result = await checkBeforePay(seller, 'GET', envWith(), fetchFn);
    assert.deepEqual(result, { checked: true, recommendation, resourceId: id });
    assert.equal(calls.length, 2);
  }
});

test('resolve without a resource is not checked', async () => {
  const seller = 'https://seller.example/unlisted';
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assertBearer(init);
    assert.equal(url, `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
    return json({ endpoints: [] });
  };
  const result = await checkBeforePay(seller, 'POST', envWith(), fetchFn);
  assert.deepEqual(result, { checked: false, note: 'vet402: url not listed' });
  assert.equal(calls.length, 1);
});

test('a record for another method is not used', async () => {
  const seller = 'https://seller.example/method-mismatch';
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assertBearer(init);
    return json({
      endpoints: [{ canonical_url: seller, method: 'GET' }],
      method_fallback: { matched_method: 'GET' },
    });
  };
  const result = await checkBeforePay(seller, 'POST', envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.equal(result.note, 'vet402: method mismatch (only GET on record)');
  assert.equal(calls.length, 1);
});

test('HTTP 500 fails open', async () => {
  const seller = 'https://seller.example/http-500';
  const fetchFn = async (url, init) => {
    assertBearer(init);
    assert.match(url, /\/resolve\?/);
    return new Response('down', { status: 500 });
  };
  const result = await checkBeforePay(seller, 'GET', envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.equal(result.note, 'vet402: vet402 HTTP 500');
});

test('timeout fails open', async () => {
  const seller = 'https://seller.example/timeout';
  const fetchFn = async (_url, init) => {
    assertBearer(init);
    assert.ok(init?.signal);
    assert.equal(init.signal.aborted, false);
    throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
  };
  const result = await checkBeforePay(seller, 'GET', envWith(), fetchFn);
  assert.equal(result.checked, false);
  assert.match(result.note, /^vet402: The operation was aborted due to timeout/);
});

test('second call does not resolve again', async () => {
  const seller = 'https://seller.example/cached';
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push(url);
    assert.equal(new Headers(init?.headers).get('authorization'), 'Bearer k');
    if (url.includes('/resolve?')) {
      const method = new URL(url).searchParams.get('method');
      return json({ resource: { resource_id: `res_${method}` } });
    }
    assert.match(url, /\/decision\?role=payer&network=eip155%3A42220$/);
    return json({ recommendation: 'ALLOW' });
  };
  const env = { VET402_API_KEY: 'k', VET402_BASE_URL: `${VET_BASE}/` };
  const first = await checkBeforePay(seller, 'GET', env, fetchFn);
  const second = await checkBeforePay(seller, 'GET', { ...env, VET402_BASE_URL: VET_BASE }, fetchFn);
  const otherMethod = await checkBeforePay(seller, 'POST', env, fetchFn);
  assert.equal(first.resourceId, 'res_GET');
  assert.equal(second.resourceId, 'res_GET');
  assert.equal(otherMethod.resourceId, 'res_POST');
  assert.deepEqual(calls.filter((url) => url.includes('/resolve?')), [
    `${VET_BASE}/resolve?method=GET&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
    `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`,
  ]);
  assert.equal(calls.filter((url) => url.includes('/decision?')).length, 3);
});

test('paidFetch does not pay when vet402 returns BLOCK', async () => {
  const seller = 'https://seller.example/paid-block';
  const id = 'res_paid_block';
  const keys = ['REPLAYCHECK_AGENT_PRIVATE_KEY', 'VET402_API_KEY', 'VET402_BASE_URL'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const origFetch = globalThis.fetch;
  const calls = [];
  process.env.REPLAYCHECK_AGENT_PRIVATE_KEY = TEST_KEY;
  process.env.VET402_API_KEY = VET_KEY;
  process.env.VET402_BASE_URL = VET_BASE;
  globalThis.fetch = async (input, init) => {
    const url = String(input instanceof URL ? input.href : input);
    calls.push(url);
    assertBearer(init);
    if (url.includes('/resolve?')) {
      assert.equal(url, `${VET_BASE}/resolve?method=POST&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
      return json({ resource: { resource_id: id } });
    }
    if (url.includes('/decision?')) {
      assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer&network=eip155%3A42220`);
      return json({ recommendation: 'BLOCK' });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const spentBefore = spentAtomic();
  const receiptsBefore = receipts.length;
  try {
    await assert.rejects(() => paidFetch(seller, { method: 'post' }), (err) => {
      assert.ok(err instanceof Vet402BlockError);
      assert.equal(err.url, seller);
      assert.equal(err.resourceId, id);
      assert.equal(err.message, `vet402 BLOCK: ${seller} refused before payment (resource ${id})`);
      return true;
    });
    assert.equal(spentAtomic(), spentBefore);
    assert.equal(receipts.length, receiptsBefore);
    assert.equal(calls.some((url) => url === seller), false);
    assert.equal(calls.filter((url) => url.includes('/resolve?')).length, 1);
  } finally {
    globalThis.fetch = origFetch;
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('lowercase block with surrounding spaces is BLOCK', async () => {
  const seller = 'https://seller.example/block-spaces';
  const id = 'res_block_spaces';
  const fetchFn = async (url, init) => {
    assertBearer(init);
    if (url.includes('/resolve?')) return json({ resource: { resource_id: id } });
    return json({ recommendation: ' block ' });
  };
  const result = await checkBeforePay(seller, 'GET', envWith(), fetchFn);
  assert.deepEqual(result, { checked: true, recommendation: 'BLOCK', resourceId: id });
});

test('MAYBE is not a decision', async () => {
  const seller = 'https://seller.example/maybe';
  const fetchFn = async (url) => {
    if (url.includes('/resolve?')) return json({ resource: { resource_id: 'res_maybe' } });
    return json({ recommendation: 'MAYBE' });
  };
  const result = await checkBeforePay(seller, 'GET', envWith(), fetchFn);
  assert.deepEqual(result, { checked: false, note: 'vet402: unknown recommendation' });
});

test('decision HTTP 500 evicts the id so the next call resolves again', async () => {
  const seller = 'https://seller.example/decision-500';
  let decisionStatus = 200;
  const resolves = [];
  const fetchFn = async (url, init) => {
    assertBearer(init);
    if (url.includes('/resolve?')) {
      resolves.push(url);
      return json({ resource: { resource_id: 'res_evict' } });
    }
    assert.equal(url, `${VET_BASE}/resources/res_evict/decision?role=payer&network=eip155%3A42220`);
    if (decisionStatus !== 200) return new Response('down', { status: decisionStatus });
    return json({ recommendation: 'ALLOW' });
  };
  const env = envWith();
  const ok = await checkBeforePay(seller, 'GET', env, fetchFn);
  assert.equal(ok.recommendation, 'ALLOW');
  assert.equal(resolves.length, 1);
  decisionStatus = 500;
  const failed = await checkBeforePay(seller, 'GET', env, fetchFn);
  assert.equal(failed.checked, false);
  assert.equal(failed.note, 'vet402: vet402 HTTP 500');
  assert.equal(resolves.length, 1);
  decisionStatus = 200;
  const again = await checkBeforePay(seller, 'GET', env, fetchFn);
  assert.equal(again.recommendation, 'ALLOW');
  assert.equal(resolves.length, 2);
});

test('a fetch that ends only when aborted fails open within the short budget', { timeout: 3_000 }, async () => {
  const seller = 'https://seller.example/abort-budget';
  const budget = 200;
  const signals = [];
  const fetchFn = (url, init) => {
    signals.push(init?.signal);
    if (url.includes('/resolve?')) return json({ resource: { resource_id: 'res_abort' } });
    return new Promise((resolve, reject) => {
      const signal = init?.signal;
      const done = () => reject(signal?.reason ?? new Error('aborted'));
      if (!signal) return;
      if (signal.aborted) done();
      else signal.addEventListener('abort', done, { once: true });
    });
  };
  const started = Date.now();
  const result = await checkBeforePay(seller, 'GET', { ...envWith(), VET402_TIMEOUT_MS: String(budget) }, fetchFn);
  const elapsed = Date.now() - started;
  assert.equal(result.checked, false);
  assert.match(result.note, /^vet402: /);
  assert.equal(signals.length, 2);
  assert.ok(signals[0]);
  assert.equal(signals[0], signals[1]);
  assert.equal(signals[0].aborted, true);
  assert.ok(elapsed >= 80, `elapsed ${elapsed}ms`);
  assert.ok(elapsed < 1_000, `elapsed ${elapsed}ms`);
});

test('id cache is keyed by API base', async () => {
  const seller = 'https://seller.example/base-key';
  const bases = ['https://vet402.test/a/v1', 'https://vet402.test/b/v1'];
  const resolves = [];
  const fetchFn = async (url) => {
    if (url.includes('/resolve?')) {
      resolves.push(new URL(url).origin + new URL(url).pathname.replace(/\/resolve$/, ''));
      const id = url.startsWith(bases[0]) ? 'res_a' : 'res_b';
      return json({ resource: { resource_id: id } });
    }
    return json({ recommendation: 'ALLOW' });
  };
  const first = await checkBeforePay(seller, 'GET', envWith(bases[0]), fetchFn);
  const again = await checkBeforePay(seller, 'GET', envWith(bases[0]), fetchFn);
  const other = await checkBeforePay(seller, 'GET', envWith(bases[1]), fetchFn);
  assert.equal(first.resourceId, 'res_a');
  assert.equal(again.resourceId, 'res_a');
  assert.equal(other.resourceId, 'res_b');
  assert.deepEqual(resolves, [bases[0], bases[1]]);
});

test('resolve query encodes the method', async () => {
  const seller = 'https://seller.example/encode-method?x=1';
  const method = 'A&B';
  let seen;
  const fetchFn = async (url, init) => {
    seen = url;
    assertBearer(init);
    return json({ endpoints: [] });
  };
  const result = await checkBeforePay(seller, method, envWith(), fetchFn);
  assert.equal(seen, `${VET_BASE}/resolve?method=${encodeURIComponent(method)}&network=eip155%3A42220&q=${encodeURIComponent(seller)}`);
  assert.equal(result.checked, false);
  assert.equal(result.note, 'vet402: url not listed');
});

test('id cache keeps at most 500 entries and drops the oldest', async () => {
  let resolves = 0;
  const fetchFn = async (url) => {
    if (url.includes('/resolve?')) {
      resolves += 1;
      return json({ resource: { resource_id: `res_${resolves}` } });
    }
    return json({ recommendation: 'WARN' });
  };
  const env = envWith();
  for (let i = 0; i < 500; i++) {
    await checkBeforePay(`https://seller.example/cap/${i}`, 'GET', env, fetchFn);
  }
  assert.equal(resolves, 500);
  const still = await checkBeforePay('https://seller.example/cap/0', 'GET', env, fetchFn);
  assert.equal(still.checked, true);
  assert.equal(resolves, 500);
  await checkBeforePay('https://seller.example/cap/500', 'GET', env, fetchFn);
  assert.equal(resolves, 501);
  await checkBeforePay('https://seller.example/cap/0', 'GET', env, fetchFn);
  assert.equal(resolves, 502);
});

test('an out-of-range VET402_TIMEOUT_MS fails open and does not throw', async () => {
  const result = await checkBeforePay('https://seller.example/range', 'GET', { VET402_API_KEY: 'k', VET402_TIMEOUT_MS: '1e20' }, async () => new Response('{}'));
  assert.equal(result.checked, false);
});
