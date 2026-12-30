import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createApi } from '../src/http.js';
import { openInventory } from '../src/inventory.js';

async function fixture(t, dbPath = ':memory:') {
  const token = randomBytes(32).toString('hex');
  const inventory = openInventory(dbPath);
  const server = createApi(inventory, { token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    inventory.close();
  });

  async function call(path, { method = 'GET', payload, key, headers = {}, auth = true } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        ...(auth && { Authorization: `Bearer ${token}` }),
        ...(payload !== undefined && { 'Content-Type': 'application/json' }),
        ...(key && { 'Idempotency-Key': key }),
        ...headers,
      },
      body: payload === undefined ? undefined : typeof payload === 'string' ? payload : JSON.stringify(payload),
    });
    return { status: response.status, headers: response.headers, data: await response.json() };
  }

  return {
    call, base, token,
    product: (sku, onHand) => call('/v1/products', { method: 'POST', payload: { sku, name: sku, onHand } }),
    reserve: (key, items) => call('/v1/reservations', { method: 'POST', key, payload: { items } }),
    finish: (id, status) => call(`/v1/reservations/${id}/status`, { method: 'PUT', payload: { status } }),
  };
}

test('health, autenticação e erros têm contrato HTTP', async (t) => {
  const { call } = await fixture(t);
  assert.deepEqual((await call('/healthz', { auth: false })).data, { status: 'ok' });
  const unauthorized = await call('/v1/products/A', { auth: false });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('www-authenticate'), 'Bearer');
  assert.equal(unauthorized.headers.get('cache-control'), 'no-store');
  assert.equal(unauthorized.headers.get('x-request-id'), unauthorized.data.error.requestId);
  assert.equal((await call('/v1/products/A')).data.error.code, 'PRODUCT_NOT_FOUND');
});

test('validação rejeita tipos, campos, chaves, percent encoding e mensagens grandes', async (t) => {
  const { call, product, reserve } = await fixture(t);
  assert.equal((await product('A', -1)).status, 400);
  assert.equal((await product('a', 0)).status, 400);
  assert.equal((await call('/v1/products/%27')).status, 400);
  assert.equal((await product('A', 2)).headers.get('location'), '/v1/products/A');
  assert.equal((await product('A', 3)).data.error.code, 'SKU_EXISTS');
  assert.equal((await reserve(undefined, [{ sku: 'A', quantity: 1 }])).status, 400);
  assert.equal((await reserve('duplicate-1', [{ sku: 'A', quantity: 1 }, { sku: 'A', quantity: 1 }])).status, 400);
  const post = (payload, headers) => call('/v1/products', { method: 'POST', payload, headers });
  assert.equal((await post('{')).data.error.code, 'INVALID_JSON');
  assert.equal((await post({ sku: 'B', name: 'B', onHand: 0, extra: true })).status, 400);
  assert.equal((await post('{}', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post(' '.repeat(16_385))).status, 413);
});

test('validação de tamanho também funciona para transferência em chunks', async (t) => {
  const { base, token } = await fixture(t);
  const status = await new Promise((resolve, reject) => {
    const stream = request(`${base}/v1/products`, {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    }, (response) => {
      response.resume();
      response.once('end', () => resolve(response.statusCode));
    });
    stream.once('error', reject);
    stream.write(' '.repeat(8192));
    stream.end(' '.repeat(8193));
  });
  assert.equal(status, 413);
});

test('reserva multitem usa rollback, normaliza reenvio e cancela uma vez', async (t) => {
  const api = await fixture(t);
  await api.product('A', 10);
  await api.product('B', 1);
  const a = { sku: 'A', quantity: 3 };
  const b = { sku: 'B', quantity: 1 };
  const failed = await api.reserve('checkout-1', [a, { ...b, quantity: 2 }]);
  assert.equal(failed.data.error.code, 'INSUFFICIENT_STOCK');
  assert.equal((await api.call('/v1/products/A')).data.available, 10);
  const created = await api.reserve('checkout-1', [a, b]);
  assert.equal(created.status, 201);
  const replay = await api.reserve('checkout-1', [b, a]);
  assert.equal(replay.status, 200);
  assert.deepEqual(replay.data, created.data);
  assert.equal((await api.reserve('checkout-1', [a])).data.error.code, 'IDEMPOTENCY_CONFLICT');
  assert.equal((await api.call('/v1/products/A')).data.available, 7);
  const id = created.data.id;
  assert.equal((await api.finish(id, 'cancelled')).data.status, 'cancelled');
  assert.equal((await api.finish(id, 'cancelled')).status, 200);
  assert.equal((await api.finish(id, 'confirmed')).status, 409);
  assert.equal((await api.call(`/v1/reservations/${id}`)).data.status, 'cancelled');
  assert.equal((await api.call('/v1/products/A')).data.available, 10);
});

test('disputa pelo último saldo e confirmação preservam as invariantes', async (t) => {
  const api = await fixture(t);
  await api.product('A', 3);
  const results = await Promise.all(Array.from({ length: 12 }, (_, index) =>
    api.reserve(`checkout-${index}`, [{ sku: 'A', quantity: 3 }])));
  assert.equal(results.filter(({ status }) => status === 201).length, 1);
  assert.equal(results.filter(({ status }) => status === 409).length, 11);
  const winner = results.find(({ status }) => status === 201);
  assert.equal((await api.finish(winner.data.id, 'confirmed')).data.status, 'confirmed');
  assert.equal((await api.finish(winner.data.id, 'confirmed')).status, 200);
  assert.deepEqual((await api.call('/v1/products/A')).data, { sku: 'A', name: 'A', onHand: 0, reserved: 0, available: 0 });
});

test('entradas são idempotentes e persistem após reabertura do SQLite', async (t) => {
  const scratch = new URL('../data/', import.meta.url);
  await mkdir(scratch, { recursive: true });
  const directory = await mkdtemp(join(fileURLToPath(scratch), 'test-'));
  t.after(() => rm(directory, { recursive: true }));
  const path = join(directory, 'test.sqlite');
  const first = openInventory(path);
  const input = { sku: 'A', name: 'Produto', onHand: 3 };
  let receipt;
  try {
    first.createProduct(input);
    receipt = first.receive('A', 'supplier-1', 4).data;
    first.reserve('checkout-1', [{ sku: 'A', quantity: 1 }]);
  } finally {
    first.close();
  }
  await t.test('reabre e verifica saldo e reenvio', async (child) => {
    const api = await fixture(child, path);
    const receive = (quantity) => api.call('/v1/products/A/receipts', {
      method: 'POST', key: 'supplier-1', payload: { quantity },
    });
    const replay = await receive(4);
    assert.equal(replay.status, 200);
    assert.deepEqual(replay.data, receipt);
    assert.equal((await receive(5)).data.error.code, 'IDEMPOTENCY_CONFLICT');
    assert.equal((await api.call('/v1/products/A')).data.available, 6);
    assert.equal((await api.reserve('checkout-1', [{ sku: 'A', quantity: 1 }])).status, 200);
  });
});
