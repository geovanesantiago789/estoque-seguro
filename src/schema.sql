CREATE TABLE IF NOT EXISTS products (
  sku TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  on_hand INTEGER NOT NULL CHECK (on_hand BETWEEN 0 AND 1000000000),
  reserved INTEGER NOT NULL DEFAULT 0 CHECK (reserved BETWEEN 0 AND on_hand)
) STRICT;

CREATE TABLE IF NOT EXISTS reservations (
  id TEXT PRIMARY KEY,
  request_key TEXT NOT NULL UNIQUE,
  request_body TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'confirmed', 'cancelled')),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS reservation_items (
  reservation_id TEXT NOT NULL REFERENCES reservations(id),
  sku TEXT NOT NULL REFERENCES products(sku),
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000000000),
  PRIMARY KEY (reservation_id, sku)
) STRICT;

CREATE TABLE IF NOT EXISTS receipts (
  sku TEXT NOT NULL REFERENCES products(sku),
  request_key TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 1000000000),
  on_hand INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (sku, request_key)
) STRICT;
