import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { ApiError } from './errors.js';
import { finalStatus, idempotencyKey, product, receipt, reservation, sku, TOKEN_PATTERN } from './validation.js';

const MAX_BODY = 16 * 1024;
const productPath = /^\/v1\/products\/([^/]+)(\/receipts)?$/;
const reservationPath = /^\/v1\/reservations\/([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})(\/status)?$/;

async function readJson(request) {
  const media = request.headers['content-type']?.split(';', 1)[0].trim().toLowerCase();
  if (media !== 'application/json') throw new ApiError(415, 'UNSUPPORTED_MEDIA', 'Use application/json.');
  if (Number(request.headers['content-length']) > MAX_BODY) {
    throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Corpo acima de 16 KiB.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'Corpo acima de 16 KiB.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError(400, 'INVALID_JSON', 'Corpo deve conter JSON UTF-8 válido.');
  }
}

export function createApi(inventory, { token, log = console.error }) {
  if (typeof token !== 'string' || !TOKEN_PATTERN.test(token)) throw new Error('API_TOKEN inválido.');
  const secret = Buffer.from(token);
  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, async (request, response) => {
    const requestId = randomUUID();
    const { method, url } = request;

    function send(status, data, headers = {}) {
      if (response.destroyed) return;
      response.writeHead(status, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
        'X-Request-Id': requestId,
        ...headers,
      });
      response.end(JSON.stringify(data));
    }

    try {
      if (method === 'GET' && url === '/healthz') {
        inventory.health();
        return send(200, { status: 'ok' });
      }
      const supplied = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{32,128})$/i)?.[1];
      if (!supplied || supplied.length !== secret.length || !timingSafeEqual(Buffer.from(supplied), secret)) {
        throw new ApiError(401, 'UNAUTHORIZED', 'Token inválido ou ausente.');
      }
      if (method === 'POST' && url === '/v1/products') {
        const data = inventory.createProduct(product(await readJson(request)));
        return send(201, data, { Location: `/v1/products/${data.sku}` });
      }
      const productMatch = productPath.exec(url);
      if (productMatch && method === 'GET' && !productMatch[2]) {
        return send(200, inventory.getProduct(sku(productMatch[1])));
      }
      if (productMatch && method === 'POST' && productMatch[2]) {
        const key = idempotencyKey(request.headers['idempotency-key']);
        const result = inventory.receive(sku(productMatch[1]), key, receipt(await readJson(request)));
        return send(result.created ? 201 : 200, result.data);
      }
      if (method === 'POST' && url === '/v1/reservations') {
        const key = idempotencyKey(request.headers['idempotency-key']);
        const result = inventory.reserve(key, reservation(await readJson(request)));
        return send(result.created ? 201 : 200, result.data, { Location: `/v1/reservations/${result.data.id}` });
      }
      const reservationMatch = reservationPath.exec(url);
      if (reservationMatch && method === 'GET' && !reservationMatch[2]) {
        return send(200, inventory.getReservation(reservationMatch[1]));
      }
      if (reservationMatch && method === 'PUT' && reservationMatch[2]) {
        return send(200, inventory.finalize(reservationMatch[1], finalStatus(await readJson(request))));
      }
      throw new ApiError(404, 'ROUTE_NOT_FOUND', 'Rota não encontrada.');
    } catch (error) {
      request.resume();
      const busy = error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 5;
      const failure = error instanceof ApiError ? error : busy
        ? new ApiError(503, 'DATABASE_BUSY', 'Banco ocupado. Tente novamente.')
        : new ApiError(500, 'INTERNAL_ERROR', 'Erro interno.');
      if (failure.status === 500) log({ requestId, error: error.name, code: error.code });
      const headers = {};
      if (failure.status === 401) headers['WWW-Authenticate'] = 'Bearer';
      if (failure.status === 503) headers['Retry-After'] = '1';
      return send(failure.status, { error: { code: failure.code, message: failure.message, requestId } }, headers);
    }
  });
}
