import { ApiError } from './errors.js';

export const MAX_STOCK = 1_000_000_000;
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,128}$/;
const skuPattern = /^[A-Z0-9][A-Z0-9-]{0,31}$/;
const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{7,79}$/;

function invalid(message) {
  throw new ApiError(400, 'INVALID_INPUT', message);
}

function shape(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.keys(value).length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    invalid(`Campos esperados: ${keys.join(', ')}.`);
  }
}

export function sku(value) {
  if (typeof value !== 'string' || !skuPattern.test(value)) invalid('SKU inválido.');
  return value;
}

function integer(value, min) {
  if (!Number.isInteger(value) || value < min || value > MAX_STOCK) {
    invalid(`Quantidade deve ser um inteiro entre ${min} e ${MAX_STOCK}.`);
  }
  return value;
}

export function product(value) {
  shape(value, ['sku', 'name', 'onHand']);
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100 ||
      /\p{Cc}/u.test(value.name)) invalid('Nome deve ter de 1 a 100 caracteres sem controles.');
  return { sku: sku(value.sku), name: value.name.trim(), onHand: integer(value.onHand, 0) };
}

export function reservation(value) {
  shape(value, ['items']);
  if (!Array.isArray(value.items) || value.items.length < 1 || value.items.length > 50) {
    invalid('Informe de 1 a 50 itens.');
  }
  const items = value.items.map((item) => {
    shape(item, ['sku', 'quantity']);
    return { sku: sku(item.sku), quantity: integer(item.quantity, 1) };
  });
  if (new Set(items.map((item) => item.sku)).size !== items.length) invalid('SKU repetido.');
  return items.sort((a, b) => (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));
}

export function receipt(value) {
  shape(value, ['quantity']);
  return integer(value.quantity, 1);
}

export function idempotencyKey(value) {
  if (typeof value !== 'string' || !keyPattern.test(value)) invalid('Idempotency-Key inválida ou ausente.');
  return value;
}

export function finalStatus(value) {
  shape(value, ['status']);
  if (!['confirmed', 'cancelled'].includes(value.status)) invalid('Status inválido.');
  return value.status;
}
