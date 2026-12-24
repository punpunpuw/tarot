import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import Database from 'better-sqlite3';
import { randomInt, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import deck from './deck.json' with { type: 'json' };

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = Number(process.env.PORT || 3000);
const PRICE_THB = Number(process.env.PRICE_THB || 20);
const MIN_THB = 20;

// TEST MODE ONLY: this version never contacts Omise or any payment provider.
if (!Number.isInteger(PRICE_THB) || PRICE_THB < MIN_THB || PRICE_THB > 150000) {
  throw new Error(`PRICE_THB must be a whole number from ${MIN_THB} to 150000.`);
}

const dbDir = path.join(__dirname, 'data');
fs.mkdirSync(dbDir, { recursive: true });
const db = new Database(path.join(dbDir, 'moon-deck.sqlite'));
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    charge_id TEXT UNIQUE NOT NULL,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'THB',
    status TEXT NOT NULL,
    spread_json TEXT NOT NULL,
    qr_url TEXT,
    created_at TEXT NOT NULL,
    paid_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_orders_charge_id ON orders(charge_id);
`);

app.disable('x-powered-by');
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '32kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const createLimiter = rateLimit({ windowMs: 60 * 1000, limit: 5, standardHeaders: 'draft-7', legacyHeaders: false });
const statusLimiter = rateLimit({ windowMs: 60 * 1000, limit: 90, standardHeaders: 'draft-7', legacyHeaders: false });
const mockPayLimiter = rateLimit({ windowMs: 60 * 1000, limit: 10, standardHeaders: 'draft-7', legacyHeaders: false });

function secureShuffleSpread() {
  const pool = [...deck];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 3).map(card => ({ card, reversed: randomInt(100) < 28 }));
}

const findOrder = db.prepare('SELECT * FROM orders WHERE id = ?');
const markPaid = db.prepare(`
  UPDATE orders
  SET status='paid', paid_at=COALESCE(paid_at, ?)
  WHERE id=? AND status='pending'
`);

app.get('/api/config', (_req, res) => {
  res.json({
    amount: PRICE_THB,
    currency: 'THB',
    paymentMethod: 'MOCK',
    provider: 'mock',
    testMode: true,
    minimumAmount: MIN_THB
  });
});

// Creates a local test order only. No QR code or real payment is created.
app.post('/api/orders', createLimiter, (_req, res) => {
  try {
    const amount = PRICE_THB * 100;
    const orderId = randomUUID();
    const spread = secureShuffleSpread();

    db.prepare(`
      INSERT INTO orders (id, charge_id, amount, status, spread_json, created_at)
      VALUES (?, ?, ?, 'pending', ?, ?)
    `).run(
      orderId,
      `mock_${orderId}`,
      amount,
      JSON.stringify(spread),
      new Date().toISOString()
    );

    res.status(201).json({
      orderId,
      status: 'pending',
      amount: PRICE_THB,
      currency: 'THB',
      provider: 'mock',
      testMode: true
    });
  } catch (err) {
    console.error('create mock order failed:', err.message);
    res.status(500).json({ error: 'สร้างรายการทดสอบไม่สำเร็จ กรุณาลองใหม่' });
  }
});

// Test-only simulation. Anyone holding this order ID can simulate payment.
// Never use this endpoint for real sales or production payments.
app.post('/api/orders/:id/mock-pay', mockPayLimiter, (req, res) => {
  const order = findOrder.get(req.params.id);
  if (!order) return res.status(404).json({ error: 'ไม่พบรายการนี้' });
  // Do not allow this test endpoint to mark any legacy/provider order as paid.
  if (!String(order.charge_id).startsWith('mock_')) {
    return res.status(409).json({ error: 'รายการนี้ไม่ใช่รายการทดสอบ' });
  }

  if (order.status === 'pending') {
    markPaid.run(new Date().toISOString(), order.id);
  }

  const latest = findOrder.get(order.id);
  if (latest.status !== 'paid') {
    return res.status(409).json({ error: 'รายการนี้ไม่สามารถจำลองการชำระเงินได้' });
  }

  res.json({
    orderId: latest.id,
    status: latest.status,
    spread: JSON.parse(latest.spread_json),
    testMode: true
  });
});

app.get('/api/orders/:id', statusLimiter, (req, res) => {
  const order = findOrder.get(req.params.id);
  if (!order) return res.status(404).json({ error: 'ไม่พบรายการนี้' });

  const result = {
    orderId: order.id,
    status: order.status,
    testMode: true
  };

  if (order.status === 'paid') {
    result.spread = JSON.parse(order.spread_json);
  }

  res.json(result);
});

app.get('/health', (_req, res) => res.json({ ok: true, mode: 'test' }));

app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'เกิดข้อผิดพลาดภายในระบบ' });
});

app.listen(PORT, () => {
  console.log(`MOON DECK TEST server running on port ${PORT}`);
  console.log(`TEST MODE ONLY — no real payments. Display price: THB ${PRICE_THB}`);
});
