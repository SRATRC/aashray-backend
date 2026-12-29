// What every backend journey starts with: a private backend, reset before each test, and short ways to act on it.
//   journey('Asha books a stay, pays, and gets her messages', async ({ member, pay, db, sent }) => { … });
// Run all: npm run test:journeys      One file: npm run test:journeys -- payments
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { startStack } from './stack.mjs';

export { assert };
let stack;
const base = Number(process.env.E2E_PORT || 9900);
// Each file runs in its own process; its place in the folder gives it its own port.
const own = fs.readdirSync(path.join(import.meta.dirname, 'journeys')).indexOf(path.basename(process.argv[1] || ''));

before(async () => (stack = await startStack({ port: base + (own + 1) * 2 })));
after(() => stack.stop());

const call = async (method, address, body, headers = {}) => {
  const r = await fetch(`${stack.url}/api/v1${address}`, {
    method, headers: { 'content-type': 'application/json', ...headers }, ...(body && { body: JSON.stringify(body) })
  });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const tokens = {};
const staff = (role) => async (method, address, body) => {
  tokens[role] ||= (await call('POST', '/admin/auth/login', { username: role, password: stack.world.password })).body.token;
  return call(method, address, body, { authorization: `Bearer ${tokens[role]}` });
};

/** known: a fault the backend has today. The journey must fail until someone fixes it. */
export const journey = (name, body, { known, ...options } = {}) =>
  test(known ? `${name}  (known fault: ${known})` : name, options, async () => {
    if (!known) return run(body);
    const works = await run(body).then(() => true, () => false);
    if (works) assert.fail(`This was a known fault (${known}) and now it works. Remove "known" from the test.`);
  });

async function run(body) {
  await stack.control('POST /reset');
  const db = (sql, values) => stack.control('POST /sql', { sql, values });
  await body({
    world: stack.world, db, control: stack.control, url: stack.url,
    /** Calls the backend as the member app does. */
    member: call,
    /** Calls the backend as a staff member: await staff('roomAdmin')('PUT', '/admin/stay/checkin/123') */
    staff,
    /** The day this many days from today in India. */
    day: (n = 0) => new Date(Date.parse(`${stack.world.today}T00:00:00Z`) + n * 86400e3).toISOString().slice(0, 10),
    /** What Razorpay does after a member pays: pay(order) or pay(order, { status: 'failed' }) or { amount: 1 } or { times: 3 }. */
    pay: (order, more) => stack.control('POST /pay', { orderId: order?.id || order, ...more }),
    /** Messages are sent after the answer. This waits until the check holds and nothing more has come for a moment. */
    sent: async (enough = () => true) => {
      for (let i = 0, before = -1, quiet = 0; ; i++) {
        const s = await stack.control('GET /sent');
        const now = s.whatsapp.length + s.email.length + s.push.length;
        quiet = now === before ? quiet + 1 : 0;
        before = now;
        if ((enough(s) && quiet >= 3) || i > 100) return s;
        await new Promise((r) => setTimeout(r, 50));
      }
    },
    later: (move) => stack.control('POST /clock', move),
    sweep: () => stack.control('POST /jobs'),
    status: async (table, id) => (await db(`SELECT status FROM ${table} WHERE bookingid = ?`, [id]))[0]?.status
  });
  const { refused } = await stack.control('GET /sent');
  assert.deepEqual(refused, [], 'nothing tried to reach a real server');
}
