import test from 'node:test';
import assert from 'node:assert';
import { checkBeforePay } from '../src/vet402.js';
import { paidFetch, receipts, spentAtomic } from '../src/pay.js';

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
        assert.equal(url, `${VET_BASE}/resolve?method=GET&q=${encodeURIComponent(seller)}`);
        return json({ resource: { resource_id: id } });
      }
      assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer`);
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
    assert.equal(url, `${VET_BASE}/resolve?method=POST&q=${encodeURIComponent(seller)}`);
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
    assert.match(url, /\/decision\?role=payer$/);
    return json({ recommendation: 'ALLOW' });
  };
  const env = { VET402_API_KEY: 'k', VET402_BASE_URL: `${VET_BASE}/` };
  const first = await checkBeforePay(seller, 'GET', env, fetchFn);
  const second = await checkBeforePay(seller, 'GET', env, fetchFn);
  const otherMethod = await checkBeforePay(seller, 'POST', env, fetchFn);
  assert.equal(first.resourceId, 'res_GET');
  assert.equal(second.resourceId, 'res_GET');
  assert.equal(otherMethod.resourceId, 'res_POST');
  assert.deepEqual(calls.filter((url) => url.includes('/resolve?')), [
    `${VET_BASE}/resolve?method=GET&q=${encodeURIComponent(seller)}`,
    `${VET_BASE}/resolve?method=POST&q=${encodeURIComponent(seller)}`,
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
      assert.equal(url, `${VET_BASE}/resolve?method=POST&q=${encodeURIComponent(seller)}`);
      return json({ resource: { resource_id: id } });
    }
    if (url.includes('/decision?')) {
      assert.equal(url, `${VET_BASE}/resources/${id}/decision?role=payer`);
      return json({ recommendation: 'BLOCK' });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  const spentBefore = spentAtomic();
  const receiptsBefore = receipts.length;
  try {
    await assert.rejects(() => paidFetch(seller, { method: 'post' }), (err) => {
      assert.match(err.message, /vet402/);
      assert.match(err.message, new RegExp(id));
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
