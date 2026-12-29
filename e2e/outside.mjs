// Stand-ins for the services the backend calls: Razorpay, WhatsApp, push notifications, email and photo storage.
// Each one records what it was sent, so a test can check the message a member would have received.
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';

export const sent = { whatsapp: [], email: [], push: [], uploads: [] };
export const razorpay = { orders: new Map(), payments: new Map(), down: false };
let whatsappDown = false;

const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const id = (prefix) => `${prefix}_${crypto.randomBytes(7).toString('hex')}`;

function razorpayApi(req, res, body) {
  if (razorpay.down) return json(res, 502, { error: { description: 'Razorpay is down' } });
  const [, kind, key] = req.url.match(/^\/v1\/(orders|payments)\/?([^/?]*)/) || [];
  if (kind === 'orders' && req.method === 'POST') {
    const { amount, currency = 'INR', receipt, notes } = JSON.parse(body);
    if (!Number.isInteger(amount) || amount < 100) {
      return json(res, 400, { error: { code: 'BAD_REQUEST_ERROR', description: 'The amount must be at least INR 1.00' } });
    }
    const order = { id: id('order'), entity: 'order', amount, amount_paid: 0, amount_due: amount, currency, receipt, notes, status: 'created', attempts: 0 };
    razorpay.orders.set(order.id, order);
    return json(res, 200, order);
  }
  const found = razorpay[kind]?.get(key);
  return found
    ? json(res, 200, found)
    : json(res, 400, { error: { code: 'BAD_REQUEST_ERROR', description: 'The id provided does not exist' } });
}

/** What Razorpay does when a member finishes on its payment page. Returns the webhook body the backend should get. */
export function razorpayPays(orderId, { status = 'captured', amount } = {}) {
  const order = razorpay.orders.get(orderId);
  if (!order) throw new Error(`No Razorpay order ${orderId}`);
  const payment = {
    id: id('pay'), entity: 'payment', amount: amount ?? order.amount, currency: order.currency, status, order_id: orderId, method: 'upi'
  };
  razorpay.payments.set(payment.id, payment);
  order.attempts += 1;
  order.status = status === 'captured' ? 'paid' : 'attempted';
  return { entity: 'event', event: `payment.${status}`, payload: { payment: { entity: payment } } };
}

export function outsideServer() {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const host = req.headers['x-outside-host'] || '';
      if (host === 'api.razorpay.com') return razorpayApi(req, res, raw.toString());
      if (host.endsWith('facebook.com') || host === 'whatsapp.test') {
        if (whatsappDown) return json(res, 500, { error: { message: 'WhatsApp is down' } });
        const m = JSON.parse(raw);
        const text = (m.template?.components || []).flatMap((c) => (c.parameters || []).map((p) => p.text ?? p.payload ?? ''));
        sent.whatsapp.push({ to: String(m.to), template: m.template?.name, text });
        return json(res, 200, { messages: [{ id: id('wamid') }] });
      }
      if (host === 'exp.host') {
        let list = [];
        try { list = [JSON.parse(raw)].flat(); } catch { list = []; }
        if (req.url.includes('getReceipts')) return json(res, 200, { data: {} });
        sent.push.push(...list);
        return json(res, 200, { data: list.map(() => ({ status: 'ok', id: id('ticket') })) });
      }
      if (host.endsWith('amazonaws.com')) {
        if (req.method === 'PUT') sent.uploads.push({ key: req.url, bytes: raw.length });
        res.writeHead(200, { etag: '"e2e"' });
        return res.end();
      }
      globalThis.__e2e.refused.push(`${host}${req.url}`);
      json(res, 502, { error: `no stand-in for ${host}` });
    });
  });
  return new Promise((ok) => server.listen(0, () => ok(server.address().port)));
}

/** A mail server that accepts everything and keeps the readable parts. */
export function mailServer() {
  const server = net.createServer((socket) => {
    let data = null;
    let buffer = '';
    socket.write('220 e2e\r\n');
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (data) {
          if (line !== '.') { data.push(line); continue; }
          const mail = data.join('\n');
          const header = (name) => (mail.match(new RegExp(`^${name}: ([^\\n]*(?:\\n[ \\t][^\\n]*)*)`, 'mi')) || [])[1]?.replace(/\n\s+/g, ' ');
          const body = mail.slice(mail.indexOf('\n\n') + 2).replace(/=\n/g, '').replace(/=([0-9A-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
          sent.email.push({ to: header('To'), cc: header('Cc'), subject: header('Subject'), body });
          data = null;
          socket.write('250 ok\r\n');
        } else if (/^DATA/i.test(line)) { data = []; socket.write('354 go\r\n'); }
        else if (/^EHLO/i.test(line)) socket.write('250-e2e\r\n250 AUTH PLAIN LOGIN\r\n');
        else if (/^AUTH/i.test(line)) socket.write('235 ok\r\n');
        else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 ok\r\n');
      }
    });
  });
  return new Promise((ok) => server.listen(0, () => ok(server.address().port)));
}

export function setOutside({ razorpay: r, whatsapp: w }) {
  if (r) razorpay.down = r === 'down';
  if (w) whatsappDown = w === 'down';
}

export function clearOutside() {
  for (const list of Object.values(sent)) list.length = 0;
  razorpay.orders.clear();
  razorpay.payments.clear();
  razorpay.down = false;
  whatsappDown = false;
  globalThis.__e2e.refused.length = 0;
}
