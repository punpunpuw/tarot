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
const SECRET = process.env.OMISE_SECRET_KEY || '';
const PRICE_THB = Number(process.env.PRICE_THB || 20);
const WEBHOOK_PATH = process.env.WEBHOOK_PATH || '/api/webhooks/omise';
const MIN_THB = 20;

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

function requireConfigured() {
  if (!SECRET || SECRET.includes('REPLACE_ME')) {
    const err = new Error('ระบบชำระเงินยังไม่ได้ตั้งค่า Secret Key');
    err.status = 503;
    throw err;
  }
}

async function omiseRequest(method, endpoint, form) {
  requireConfigured();
  const headers = {
    Authorization: `Basic ${Buffer.from(`${SECRET}:`).toString('base64')}`,
    Accept: 'application/json'
  };
  let body;
  if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(form).toString();
  }
  const response = await fetch(`https://api.omise.co${endpoint}`, { method, headers, body, signal: AbortSignal.timeout(15000) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const err = new Error(data?.message || `Payment provider returned HTTP ${response.status}`);
    err.status = 502;
    throw err;
  }
  return data;
}

function secureShuffleSpread() {
  const pool = [...deck];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, 3).map(card => ({ card, reversed: randomInt(100) < 28 }));
}

const findOrder = db.prepare('SELECT * FROM orders WHERE id = ?');
const markPaid = db.prepare(`UPDATE orders SET status='paid', paid_at=COALESCE(paid_at, ?) WHERE id=? AND status!='paid'`);

async function verifyAndUpdate(order) {
  if (order.status === 'paid') return order;
  const charge = await omiseRequest('GET', `/charges/${encodeURIComponent(order.charge_id)}`);
  const exactMatch = charge.amount === order.amount && String(charge.currency).toUpperCase() === 'THB';
  if (charge.status === 'successful' && charge.paid === true && exactMatch) {
    markPaid.run(new Date().toISOString(), order.id);
    return findOrder.get(order.id);
  }
  if (charge.status === 'failed' || charge.status === 'expired') {
    db.prepare('UPDATE orders SET status=? WHERE id=? AND status!=\'paid\'').run(charge.status, order.id);
    return findOrder.get(order.id);
  }
  return order;
}

app.get('/api/config', (_req, res) => {
  res.json({ amount: PRICE_THB, currency: 'THB', paymentMethod: 'PromptPay', minimumAmount: MIN_THB });
});

app.post('/api/orders', createLimiter, async (_req, res) => {
  try {
    requireConfigured();
    const amount = PRICE_THB * 100;
    const orderId = randomUUID();
    const spread = secureShuffleSpread();

    // The amount is taken only from server configuration, never from browser input.
    const charge = await omiseRequest('POST', '/charges', {
      amount: String(amount),
      currency: 'THB',
      'source[type]': 'promptpay',
      description: `MOON DECK reading ${orderId}`
    });

    const qrUrl = charge?.source?.scannable_code?.image?.download_uri;
    if (!charge?.id || !qrUrl || charge.amount !== amount || String(charge.currency).toUpperCase() !== 'THB') {
      throw new Error('ผู้ให้บริการไม่ได้ส่งข้อมูล QR ที่ถูกต้องกลับมา');
    }

    db.prepare(`INSERT INTO orders (id, charge_id, amount, status, spread_json, qr_url, created_at)
      VALUES (?, ?, ?, 'pending', ?, ?, ?)`)
      .run(orderId, charge.id, amount, JSON.stringify(spread), qrUrl, new Date().toISOString());

    res.status(201).json({ orderId, status: 'pending', amount: PRICE_THB, currency: 'THB', qrUrl });
  } catch (err) {
    console.error('create order failed:', err.message);
    res.status(err.status || 502).json({ error: err.status === 503 ? err.message : 'สร้างรายการชำระเงินไม่สำเร็จ กรุณาลองใหม่ภายหลัง' });
  }
});

app.get('/api/orders/:id', statusLimiter, async (req, res) => {
  try {
    const order = findOrder.get(req.params.id);
    if (!order) return res.status(404).json({ error: 'ไม่พบรายการนี้' });
    const latest = await verifyAndUpdate(order);
    const result = { orderId: latest.id, status: latest.status };
    if (latest.status === 'pending') result.qrUrl = latest.qr_url;
    if (latest.status === 'paid') result.spread = JSON.parse(latest.spread_json);
    res.json(result);
  } catch (err) {
    console.error('check order failed:', err.message);
    res.status(502).json({ error: 'ตรวจสอบสถานะการชำระเงินไม่สำเร็จ กรุณาลองอีกครั้ง' });
  }
});

// Omise sends charge.complete events here. Never trust the webhook body alone:
// fetch the charge from Omise and verify amount, currency, paid flag and status.
app.post(WEBHOOK_PATH, async (req, res) => {
  try {
    const event = req.body;
    const chargeId = event?.data?.id;
    if (event?.key !== 'charge.complete' || !chargeId) return res.status(200).send('ignored');
    const order = db.prepare('SELECT * FROM orders WHERE charge_id=?').get(chargeId);
    if (!order) return res.status(200).send('unknown charge');
    await verifyAndUpdate(order);
    return res.status(200).send('ok');
  } catch (err) {
    console.error('webhook verification failed:', err.message);
    return res.status(500).send('verification failed');
  }
});

app.get('/health', (_req, res) => res.json({ ok: true }));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'เกิดข้อผิดพลาดภายในระบบ' });
});

app.listen(PORT, () => {
  console.log(`MOON DECK server running on http://localhost:${PORT}`);
  console.log(`PromptPay amount: THB ${PRICE_THB}`);
});
