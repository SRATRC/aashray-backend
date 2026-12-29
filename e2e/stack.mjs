// Starts one complete, private copy of Aashray's backend: its own database, its own port, nothing shared.
//   const stack = await startStack({ port: 9000 });   stack.url, stack.control('POST /reset'), stack.stop()
// By hand:  node e2e/stack.mjs 9000        then open http://127.0.0.1:9000/api/health
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mysqlServer } from './mysql.mjs';

// The log also holds every database statement; the reason it stopped is the last error line.
const reason = (log) => {
  const text = fs.readFileSync(log, 'utf8');
  const errors = text.match(/^.*(Error|sqlMessage)\b.*$/gm) || [];
  return errors.slice(-6).map((l) => l.slice(0, 300)).join('\n') + `\nFull log: ${log}`;
};

// Production runs Node 23. The newest Node cannot start the backend, and answers half a second late, so pick a version that can.
export function nodeForBackend() {
  const works = (v) => Number(v) >= 20 && Number(v) <= 24;
  if (works(process.versions.node.split('.')[0])) return process.execPath;
  const nvm = path.join(os.homedir(), '.nvm/versions/node');
  const found = (fs.existsSync(nvm) ? fs.readdirSync(nvm) : []).filter((v) => works(v.slice(1).split('.')[0])).sort().at(-1);
  if (!found) throw new Error('The backend needs Node 23. Run: nvm install 23');
  return path.join(nvm, found, 'bin/node');
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Tests live on one made-up day, so that nothing depends on the date they happen to run: 12 January 2027, 10:00 in India.
 * E2E_DAY=2027-03-31 picks another day, E2E_DAY=today the real one. Returns how far that is from the real time, in milliseconds.
 */
export const startOf = (time = '10:00', day = process.env.E2E_DAY || '2027-01-12') =>
  Date.parse(`${day === 'today' ? new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10) : day}T${time}:00+05:30`) - Date.now();

export async function startStack({ port, clockOffset = startOf(), coverage, picture } = {}) {
  const { createConnection } = await import('mysql2/promise');
  const server = await mysqlServer();
  const name = `e2e_${port}`;
  const db = await createConnection({ host: server.host, port: server.port, user: server.user, password: server.password });
  await db.query(`DROP DATABASE IF EXISTS \`${name}\``);
  await db.query(`CREATE DATABASE \`${name}\``);
  await db.end();

  // An empty folder with only the files the backend reads, so no .env file with real keys can ever be loaded.
  // The folder of the last run stays for its log; this run replaces it.
  for (const f of fs.readdirSync(os.tmpdir())) if (f.startsWith(`${name}-`)) fs.rmSync(path.join(os.tmpdir(), f), { recursive: true, force: true });
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-`));
  fs.symlinkSync(path.join(ROOT, 'emails'), path.join(cwd, 'emails'));
  const log = path.join(cwd, 'server.log');

  const child = fork(path.join(ROOT, 'e2e/server.mjs'), {
    cwd,
    execPath: nodeForBackend(),
    execArgv: ['--require', path.join(ROOT, 'e2e/preload.cjs')],
    stdio: ['ignore', fs.openSync(log, 'w'), fs.openSync(log, 'a'), 'ipc'],
    env: {
      PATH: process.env.PATH, HOME: process.env.HOME, TZ: 'UTC',
      NODE_ENV: 'prod', PORT: String(port), LOG_DIR: path.join(cwd, 'logs'), E2E_CLOCK_OFFSET: String(clockOffset),
      ...(coverage && { NODE_V8_COVERAGE: coverage }),
      ...(picture && { E2E_PICTURE: picture }),
      DB_HOST: server.host, DB_PORT: String(server.port), DB_USERNAME: server.user, DB_PASSWORD: server.password, DB_NAME: name,
      SECRET: 'e2e', SESSION_SECRET: 'e2e', RAZORPAY_KEY_ID: 'rzp_e2e', RAZORPAY_KEY_SECRET: 'e2e', RAZORPAY_WEBHOOK_SECRET: 'e2e',
      SES_SMTP_HOST: '127.0.0.1', SES_SMTP_EMAIL: 'aashray@example.invalid', SES_SMTP_USERNAME: 'e2e', SES_SMTP_PASSWORD: 'e2e',
      WHATSAPP_API_URL: 'https://whatsapp.test/messages', WHATSAPP_BEARER_TOKEN: 'e2e',
      AWS_REGION: 'ap-south-1', AWS_ACCESS_KEY_ID: 'e2e', AWS_SECRET_ACCESS_KEY: 'e2e', AWS_S3_BUCKET_NAME: 'e2e',
      FRONTEND_URL: process.env.E2E_PANEL_URL || 'http://127.0.0.1:5500', ADMIN_DOMAIN: process.env.E2E_PANEL_URL || 'http://127.0.0.1:5500'
    }
  });
  await new Promise((ok, fail) => {
    child.once('message', ok);
    child.once('exit', (code) => fail(new Error(`The backend stopped while starting (${code}).\n${reason(log)}`)));
  });

  const control = async (call, body) => {
    const [method, url] = call.split(' ');
    const r = await fetch(`http://127.0.0.1:${port + 1}${url}`, {
      method, headers: { connection: 'close' }, // Node 26 is slow to use a connection again
      ...(method !== 'GET' && { body: JSON.stringify(body || {}) })
    });
    const data = await r.json();
    if (!r.ok) throw new Error(`${call}: ${data?.error || r.status}`);
    return data;
  };
  return {
    port, log, control,
    url: `http://127.0.0.1:${port}`,
    world: await control('GET /world'),
    stop: () => new Promise((ok) => (child.once('exit', ok), child.kill('SIGTERM'), setTimeout(() => child.kill('SIGKILL'), 5000).unref()))
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const stack = await startStack({ port: Number(process.argv[2] || 9000) });
  console.log(`Backend on ${stack.url}, controls on port ${stack.port + 1}, log ${stack.log}`);
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => stack.stop().then(() => process.exit(0)));
}
