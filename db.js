const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

const dbPath = process.env.DATABASE_PATH || process.env.DB_PATH || path.join(__dirname, 'data', 'store.sqlite');
if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  fabric TEXT,
  price INTEGER NOT NULL,
  image TEXT NOT NULL,
  in_stock INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  address TEXT NOT NULL,
  items TEXT NOT NULL,
  total INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'payment_pending',
  payment_status TEXT NOT NULL DEFAULT 'pending',
  shipment_status TEXT NOT NULL DEFAULT 'unfulfilled',
  protection_status TEXT NOT NULL DEFAULT 'not_started',
  settlement_status TEXT NOT NULL DEFAULT 'not_started',
  settlement_reference TEXT,
  settlement_utr TEXT,
  settlement_manual_reference TEXT,
  manual_payment_reference TEXT,
  payment_link TEXT,
  cf_link_id TEXT,
  cf_order_id TEXT,
  payment_session_id TEXT,
  tracking TEXT,
  delivered_at TEXT,
  buyer_confirmed_at TEXT,
  dispute_reason TEXT,
  refund_id TEXT,
  refund_reference TEXT,
  refund_manual_reference TEXT,
  refund_status TEXT,
  idempotency_key TEXT UNIQUE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id),
  type TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL REFERENCES orders(id),
  cf_payment_id TEXT NOT NULL UNIQUE,
  provider_order_id TEXT,
  status TEXT NOT NULL,
  amount INTEGER,
  currency TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS checkout_attempts (
  cf_order_id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  payment_session_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS provider_events (
  event_key TEXT PRIMARY KEY,
  order_id TEXT NOT NULL REFERENCES orders(id),
  event_type TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS admin_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  action TEXT NOT NULL,
  target_id TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
`);

// Additive migrations preserve data created by the original MVP.
const columns = (table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
const addColumn = (table, name, ddl) => { if (!columns(table).has(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${ddl}`); };
for (const [name, ddl] of [
  ['payment_status', "TEXT NOT NULL DEFAULT 'pending'"],
  ['shipment_status', "TEXT NOT NULL DEFAULT 'unfulfilled'"],
  ['protection_status', "TEXT NOT NULL DEFAULT 'not_started'"],
  ['settlement_status', "TEXT NOT NULL DEFAULT 'not_started'"],
  ['settlement_reference', 'TEXT'], ['settlement_utr', 'TEXT'], ['settlement_manual_reference', 'TEXT'],
  ['manual_payment_reference', 'TEXT'], ['refund_manual_reference', 'TEXT'],
  ['cf_order_id', 'TEXT'], ['payment_session_id', 'TEXT'], ['buyer_confirmed_at', 'TEXT'],
  ['dispute_reason', 'TEXT'], ['refund_id', 'TEXT'], ['refund_reference', 'TEXT'],
  ['refund_status', 'TEXT'], ['idempotency_key', 'TEXT'],
  ['request_hash', 'TEXT'],
]) addColumn('orders', name, ddl);
addColumn('payments', 'provider_order_id', 'TEXT');
db.exec(`
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TRIGGER IF NOT EXISTS orders_settled_requires_reference
BEFORE UPDATE OF settlement_status ON orders
WHEN NEW.settlement_status = 'settled'
 AND NEW.settlement_reference IS NULL
 AND NEW.settlement_utr IS NULL
 AND NEW.settlement_manual_reference IS NULL
BEGIN
  SELECT RAISE(ABORT, 'settled requires a provider settlement ID/UTR or manual payout reference');
END;
CREATE TRIGGER IF NOT EXISTS orders_insert_settled_requires_reference
BEFORE INSERT ON orders
WHEN NEW.settlement_status = 'settled'
 AND NEW.settlement_reference IS NULL
 AND NEW.settlement_utr IS NULL
 AND NEW.settlement_manual_reference IS NULL
BEGIN
  SELECT RAISE(ABORT, 'settled requires a provider settlement ID/UTR or manual payout reference');
END;
`);

db.exec(`
INSERT INTO events (order_id, type, note)
SELECT id, 'legacy_settlement_reclassified', 'Previous MVP marked this order settled after a timer; no Cashfree settlement confirmation was recorded. Reclassified as internal eligibility only.'
FROM orders o WHERE status = 'settled'
AND NOT EXISTS (SELECT 1 FROM events e WHERE e.order_id = o.id AND e.type = 'legacy_settlement_reclassified');
INSERT INTO events (order_id, type, note)
SELECT id, 'legacy_refund_unverified', 'Previous MVP allowed manual refund marking without storing a provider reference. Verify Cashfree Dashboard history; this is not confirmed as refunded.'
FROM orders o WHERE status = 'refunded'
AND NOT EXISTS (SELECT 1 FROM events e WHERE e.order_id = o.id AND e.type = 'legacy_refund_unverified');
UPDATE orders SET
  payment_status = CASE WHEN status IN ('paid','shipped','delivered','settled','disputed','refunded') THEN 'paid' ELSE payment_status END,
  shipment_status = CASE WHEN status='shipped' THEN 'shipped' WHEN status IN ('delivered','settled','disputed','refunded') THEN 'delivered' WHEN status='paid' THEN 'processing' ELSE shipment_status END,
  protection_status = CASE WHEN status='disputed' THEN 'dispute_open' WHEN status='refunded' THEN 'refund_pending' WHEN status='settled' THEN 'settlement_eligible' WHEN status='delivered' THEN 'buyer_confirmation_pending' ELSE protection_status END,
  settlement_status = CASE WHEN status IN ('disputed','dispute_open') THEN 'dispute_hold' WHEN status='settled' THEN 'eligible' WHEN status='delivered' THEN 'protection_window' ELSE settlement_status END,
  refund_status = CASE WHEN status='refunded' AND refund_status IS NULL THEN 'unverified_legacy' ELSE refund_status END,
  status = CASE WHEN status='placed' OR status='payment_link_sent' THEN 'payment_pending' WHEN status='disputed' THEN 'dispute_open' WHEN status='delivered' THEN 'buyer_confirmation_pending' WHEN status='settled' THEN 'settlement_eligible' WHEN status='refunded' THEN 'refund_pending' ELSE status END;
CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_idempotency ON orders(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_events_order ON events(order_id, id);
CREATE INDEX IF NOT EXISTS idx_payments_order ON payments(order_id);
CREATE INDEX IF NOT EXISTS idx_checkout_attempts_order ON checkout_attempts(order_id, created_at);
`);

if (db.prepare('SELECT COUNT(*) c FROM products').get().c === 0) {
  const ins = db.prepare('INSERT INTO products (name, fabric, price, image) VALUES (?,?,?,?)');
  [
    ['Banarasi Silk — Maroon', 'Pure silk', 8999], ['Kanjivaram — Emerald', 'Silk', 12499],
    ['Chanderi — Ivory Gold', 'Chanderi cotton-silk', 3499], ['Linen — Dusty Rose', 'Linen', 2299],
    ['Organza — Sage', 'Organza', 4199], ['Bandhani — Saffron', 'Georgette', 3799],
  ].forEach(([name, fabric, price], i) => ins.run(name, fabric, price, `/img/placeholder-${i + 1}.svg`));
}

function logEvent(orderId, type, note) {
  db.prepare('INSERT INTO events (order_id, type, note) VALUES (?,?,?)').run(orderId, type, note ? String(note).slice(0, 1000) : null);
}

async function createStartupBackup() {
  if (dbPath === ':memory:') return null;
  const backupDir = path.join(path.dirname(path.resolve(dbPath)), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[-:]/g, '').replace('.', '');
  const target = path.join(backupDir, `store-${timestamp}.sqlite`);
  await db.backup(target);
  const backups = fs.readdirSync(backupDir)
    .filter((name) => /^store-\d{8}T\d{9}Z\.sqlite$/.test(name))
    .sort()
    .reverse();
  for (const stale of backups.slice(10)) fs.rmSync(path.join(backupDir, stale), { force: true });
  return target;
}

module.exports = { db, dbPath, logEvent, createStartupBackup };
