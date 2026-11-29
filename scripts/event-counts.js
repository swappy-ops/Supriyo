// Prints webhook idempotency evidence for an order (event counts only).
const { db } = require('../db');
const id = process.argv[2];
const rows = db.prepare('SELECT type, COUNT(*) c FROM events WHERE order_id = ? GROUP BY type ORDER BY type').all(id);
for (const r of rows) console.log(`${r.type}: ${r.c}`);
db.close();
