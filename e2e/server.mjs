// The real backend, started the way production starts it, on the made-up world. Started by stack.mjs, never by hand.
// Next to it runs a control server that tests use to reset the world, pay, move the clock, and see what was sent out.
import fs from 'node:fs';
import http from 'node:http';
import cron from 'node-cron';
import { clearOutside, mailServer, outsideServer, razorpayPays, sent, setOutside } from './outside.mjs';

const e2e = globalThis.__e2e;
if (!e2e || !/^e2e_/.test(process.env.DB_NAME || '')) throw new Error('Start this with e2e/stack.mjs: it refuses any database not named e2e_*');
const PORT = Number(process.env.PORT);

e2e.outsidePort = await outsideServer();
process.env.SES_SMTP_PORT = String(await mailServer());

// Scheduled jobs run when a test asks for them, not on the clock.
const jobs = [];
cron.schedule = (when, run) => (jobs.push({ when, run }), { start() {}, stop() {} });

// Everything the app asks for passes here first: it can be slowed, cut or left hanging, and it is recorded.
let network = { mode: 'up' };
let recording = null;
const emit = http.Server.prototype.emit;
http.Server.prototype.emit = function (event, req, res) {
  if (event !== 'request' || this.address()?.port !== PORT) return emit.apply(this, arguments);
  const hit = network.mode !== 'up' && (!network.match || new RegExp(network.match).test(`${req.method} ${req.url}`));
  if (hit && network.mode === 'down') return req.socket.destroy(), true;
  if (hit && network.mode === 'hang') return true;
  if (recording) record(req, res);
  const go = () => emit.call(this, event, req, res);
  return hit && network.mode === 'slow' ? (setTimeout(go, network.ms || 6000), true) : go();
};
/** The same upload with four bytes of a picture instead of a big one, so that it can be kept and sent again. */
function smallPicture(sent) {
  const start = sent.indexOf('\r\n\r\n', sent.indexOf('filename=')) + 4;
  const end = sent.indexOf('\r\n--', start);
  if (sent.length < 50_000 || start < 4 || end < 0) return sent;
  return Buffer.concat([sent.subarray(0, start), Buffer.from([255, 216, 255, 217]), sent.subarray(end)]);
}
function record(req, res) {
  if (req.url.endsWith('/razorpay/verifyPayment')) return; // paying again sends this again
  delete req.headers['if-none-match']; // a phone that kept the last answer gets "nothing changed", and there would be no answer to save
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([h]) => h.startsWith('x-') || h === 'authorization'));
  const entry = { method: req.method, url: req.url, headers };
  recording.push(entry);
  // Only watches what passes: a listener of its own would start the body flowing before the route is ready for it, and a slow or uploaded one would be lost.
  const body = [];
  const tell = req.emit;
  req.emit = function (event, chunk) {
    if (event === 'data') body.push(Buffer.from(chunk));
    if (event === 'end') {
      const sent = Buffer.concat(body);
      const type = req.headers['content-type'] || '';
      if (sent.length && /json/.test(type)) entry.body = JSON.parse(sent);
      else if (sent.length) entry.file = { type, base64: smallPicture(sent).toString('base64') };
    }
    return tell.apply(this, arguments);
  };
  const out = [];
  const { write, end } = res;
  res.write = (c, ...a) => (c && out.push(Buffer.from(c)), write.call(res, c, ...a));
  res.end = (c, ...a) => {
    if (c && typeof c !== 'function') out.push(Buffer.from(c));
    entry.status = res.statusCode;
    try { entry.response = JSON.parse(Buffer.concat(out).toString()); } catch { entry.response = null; }
    return end.call(res, c, ...a);
  };
}

const { default: sequelize } = await import('../config/database.js');
// MySQL's own clock follows the test clock too.
const { connectionManager } = sequelize;
const getConnection = connectionManager.getConnection.bind(connectionManager);
connectionManager.getConnection = async (options) => {
  const conn = await getConnection(options);
  if ((conn.e2eOffset || 0) !== e2e.offset) {
    await conn.promise().query(`SET timestamp = ${e2e.offset ? Math.floor(Date.now() / 1000) : 'DEFAULT'}`);
    conn.e2eOffset = e2e.offset;
  }
  return conn;
};
const world = await import('./world.mjs');
// Every model, also those only one route loads, so every table exists and is reset between tests.
for (const f of fs.readdirSync(new URL('../models', import.meta.url))) if (f.endsWith('.model.js')) await import(`../models/${f}`);
await sequelize.sync();
// Where the live database is narrower than the model says, so a test fails where a real member would.
await sequelize.query('ALTER TABLE utsav_booking MODIFY other VARCHAR(255) NULL');
await world.emptyTables();
await world.buildWorld();

// A copy of the fresh world. Resetting puts back only the tables that changed.
const tables = Object.values(sequelize.models).map((m) => m.getTableName());
const q = (sql) => sequelize.query(sql, { logging: false });
for (const t of tables) {
  await q(`DROP TABLE IF EXISTS \`_fresh_${t}\``);
  await q(`CREATE TABLE \`_fresh_${t}\` AS SELECT * FROM \`${t}\``);
}
const checksums = async (prefix = '') => {
  const [rows] = await q(`CHECKSUM TABLE ${tables.map((t) => `\`${prefix}${t}\``).join(', ')}`);
  return rows.map((r) => r.Checksum);
};
const fresh = await checksums();
async function reset() {
  network = { mode: 'up' };
  recording = null;
  e2e.offset = Number(process.env.E2E_CLOCK_OFFSET || 0);
  clearOutside();
  const now = await checksums();
  const changed = tables.filter((_, i) => now[i] !== fresh[i]);
  const conn = await connectionManager.getConnection();
  const run = (sql) => conn.promise().query(sql);
  try {
    await run('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of changed) {
      await run(`TRUNCATE TABLE \`${t}\``);
      await run(`INSERT INTO \`${t}\` SELECT * FROM \`_fresh_${t}\``);
    }
  } finally {
    await run('SET FOREIGN_KEY_CHECKS = 1');
    connectionManager.releaseConnection(conn);
  }
  return changed;
}

/** "11:30" in India moves the clock to that time today; a number moves it forward by that many hours. */
async function setClock({ at, hours, days }) {
  if (at) {
    const target = Date.parse(`${world.indiaDay(days || 0)}T${at}:00+05:30`);
    e2e.offset += target - Date.now();
  } else e2e.offset += ((hours || 0) + (days || 0) * 24) * 3600e3;
  return { now: new Date().toISOString(), india: `${world.indiaDay()} ${new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(11, 16)}` };
}

const control = {
  'GET /world': () => ({
    password: world.PASSWORD, people: world.PEOPLE, rooms: world.ROOMS, bookings: world.BOOKINGS, today: world.indiaDay(),
    events: dated(world.EVENTS), packages: dated(world.PACKAGES), closed: dated({ closed: world.CLOSED }).closed
  }),
  'POST /reset': reset,
  'POST /sql': async ({ sql, values }) => (await sequelize.query(sql, { replacements: values, logging: false }))[0],
  'GET /sent': () => ({ ...sent, refused: e2e.refused }),
  'POST /outside': (b) => setOutside(b),
  'POST /clock': setClock,
  'POST /network': (b) => ((network = b), b),
  'POST /record': () => ((recording = []), 'recording'),
  'GET /record': () => recording,
  // Every address the backend answers: [{ method, path }].
  'GET /routes': () => routes(app._router.stack),
  // From now on every address stops where its real work would begin and answers 299: whoever gets that was let in.
  'POST /door-only': () => doorOnly(app._router.stack),
  // What Razorpay does after a member finishes paying: it calls the backend's webhook.
  'POST /pay': async ({ orderId, status, amount, times = 1 }) => {
    const event = razorpayPays(orderId, { status, amount });
    const replies = [];
    for (let i = 0; i < times; i++) {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/v1/razorpay/verifyPayment`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(event)
      });
      replies.push({ status: r.status, body: await r.json() });
    }
    return replies.at(-1);
  },
  // Runs the scheduled jobs with this schedule. The first */30 job is the sweep that cancels unpaid bookings.
  'POST /jobs': async ({ when = '*/30 * * * *' } = {}) => {
    if (!jobs.length) await import('../cron.js');
    const due = jobs.filter((j) => j.when === when);
    for (const j of due) await j.run();
    return due.length;
  }
};
function routes(stack, under = '') {
  return stack.flatMap((layer) => {
    if (layer.route) return [layer.route.path].flat().flatMap((p) => Object.keys(layer.route.methods).map((m) => ({ method: m === '_all' ? 'ANY' : m.toUpperCase(), path: under + p })));
    if (!layer.handle.stack) return [];
    const at = layer.regexp.fast_slash ? '' : layer.regexp.source.replace(/^\^/, '').replace(/\\\/\?\(\?=.*$/, '').replace(/\\\//g, '/');
    return routes(layer.handle.stack, under + at);
  });
}
function doorOnly(stack) {
  for (const layer of stack) {
    if (layer.route) layer.route.stack.at(-1).handle = (_req, res) => res.status(299).json({});
    else if (layer.handle.stack) doorOnly(layer.handle.stack);
  }
}
const dated = (list) =>
  Object.fromEntries(Object.entries(list).map(([k, v]) => [k, { ...v, start: world.indiaDay(v.from), end: world.indiaDay(v.to) }]));

const replayed = ['/sql', '/pay', '/clock', '/jobs', '/outside'];
const controlServer = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', async () => {
    const run = control[`${req.method} ${req.url}`];
    try {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
      // What a test did besides using the app is part of the recording, so it can be done again (see replay.mjs).
      const entry = recording && replayed.includes(req.url) && { control: `${req.method} ${req.url}`, body };
      if (entry) recording.push(entry);
      const result = run ? await run(body) : null;
      if (entry) entry.response = result;
      res.writeHead(run ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result ?? null));
    } catch (err) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `${err.message}\n${err.stack}` }));
    }
  });
});

const { app } = await import('../app.js');
await new Promise((ok) => controlServer.listen(PORT + 1, ok));
for (;;) {
  const up = await fetch(`http://127.0.0.1:${PORT}/api/health`).catch(() => null);
  if (up?.ok) break;
  await new Promise((r) => setTimeout(r, 50));
}
process.send?.('ready');
process.on('disconnect', () => process.exit(0));
