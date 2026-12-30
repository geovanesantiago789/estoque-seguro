import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { ApiError } from './errors.js';
import { MAX_STOCK } from './validation.js';

const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
const missingProduct = () => new ApiError(404, 'PRODUCT_NOT_FOUND', 'Produto não encontrado.');
const missingReservation = () => new ApiError(404, 'RESERVATION_NOT_FOUND', 'Reserva não encontrada.');
const keyConflict = () => new ApiError(409, 'IDEMPOTENCY_CONFLICT', 'Chave já usada com outro conteúdo.');

export function openInventory(path) {
  const db = new DatabaseSync(path, { timeout: 5000 });
  try {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    db.exec(`BEGIN IMMEDIATE; ${schema} COMMIT;`);
  } catch (error) {
    db.close();
    throw error;
  }

  const findProduct = db.prepare(`SELECT sku, name, on_hand AS onHand, reserved,
    on_hand - reserved AS available FROM products WHERE sku = ?`);
  const insertProduct = db.prepare(`INSERT INTO products (sku, name, on_hand) VALUES (?, ?, ?)
    ON CONFLICT (sku) DO NOTHING`);
  const findReservation = db.prepare(`SELECT id, status, created_at AS createdAt
    FROM reservations WHERE id = ?`);
  const findItems = db.prepare('SELECT sku, quantity FROM reservation_items WHERE reservation_id = ? ORDER BY sku');
  const findKey = db.prepare('SELECT id, request_body AS body FROM reservations WHERE request_key = ?');
  const insertReservation = db.prepare(`INSERT INTO reservations
    (id, request_key, request_body, status, created_at) VALUES (?, ?, ?, 'active', ?)`);
  const allocate = db.prepare(`UPDATE products SET reserved = reserved + ?
    WHERE sku = ? AND on_hand - reserved >= ?`);
  const insertItem = db.prepare('INSERT INTO reservation_items VALUES (?, ?, ?)');
  const finish = db.prepare('UPDATE products SET reserved = reserved - ?, on_hand = on_hand - ? WHERE sku = ?');
  const setStatus = db.prepare('UPDATE reservations SET status = ? WHERE id = ?');
  const findReceipt = db.prepare(`SELECT sku, quantity, on_hand AS onHand, created_at AS createdAt
    FROM receipts WHERE sku = ? AND request_key = ?`);
  const addStock = db.prepare('UPDATE products SET on_hand = on_hand + ? WHERE sku = ?');
  const insertReceipt = db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?, ?)');

  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }

  function getProduct(sku) {
    const row = findProduct.get(sku);
    if (!row) throw missingProduct();
    return row;
  }

  function getReservation(id) {
    const row = findReservation.get(id);
    if (!row) throw missingReservation();
    return { ...row, items: findItems.all(id) };
  }

  return {
    close: () => db.close(),
    health: () => db.prepare('SELECT sku FROM products LIMIT 1').get(),
    createProduct({ sku, name, onHand }) {
      return transaction(() => {
        if (!insertProduct.run(sku, name, onHand).changes) {
          throw new ApiError(409, 'SKU_EXISTS', 'SKU já cadastrado.');
        }
        return getProduct(sku);
      });
    },
    getProduct,
    getReservation,
    receive(sku, key, quantity) {
      return transaction(() => {
        const previous = findReceipt.get(sku, key);
        if (previous) {
          if (previous.quantity !== quantity) throw keyConflict();
          return { created: false, data: previous };
        }
        const onHand = getProduct(sku).onHand + quantity;
        if (onHand > MAX_STOCK) throw new ApiError(409, 'STOCK_LIMIT', 'Limite de estoque excedido.');
        const createdAt = new Date().toISOString();
        addStock.run(quantity, sku);
        insertReceipt.run(sku, key, quantity, onHand, createdAt);
        return { created: true, data: { sku, quantity, onHand, createdAt } };
      });
    },
    reserve(key, items) {
      return transaction(() => {
        const body = JSON.stringify(items);
        const previous = findKey.get(key);
        if (previous) {
          if (previous.body !== body) throw keyConflict();
          return { created: false, data: getReservation(previous.id) };
        }
        const id = randomUUID();
        insertReservation.run(id, key, body, new Date().toISOString());
        for (const { sku, quantity } of items) {
          getProduct(sku);
          if (!allocate.run(quantity, sku, quantity).changes) {
            throw new ApiError(409, 'INSUFFICIENT_STOCK', `Estoque insuficiente para ${sku}.`);
          }
          insertItem.run(id, sku, quantity);
        }
        return { created: true, data: getReservation(id) };
      });
    },
    finalize(id, status) {
      return transaction(() => {
        const current = getReservation(id);
        if (current.status === status) return current;
        if (current.status !== 'active') {
          throw new ApiError(409, 'RESERVATION_FINALIZED', 'Reserva já finalizada.');
        }
        for (const { sku, quantity } of current.items) {
          finish.run(quantity, status === 'confirmed' ? quantity : 0, sku);
        }
        setStatus.run(status, id);
        return { ...current, status };
      });
    },
  };
}
