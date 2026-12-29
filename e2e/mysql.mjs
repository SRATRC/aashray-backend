// The database server the end-to-end tests use. On GitHub it is the MySQL service (E2E_MYSQL_PORT is set).
// On a Mac it is a private server with its own data folder and port, so the tests never touch any other database.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const HOME = process.env.E2E_HOME || path.join(os.homedir(), '.cache/aashray-e2e');
const PORT = 3399;

const answers = (port) =>
  new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => (s.destroy(), resolve(true)));
    s.on('error', () => resolve(false));
  });

export async function mysqlServer() {
  if (process.env.E2E_MYSQL_PORT) {
    return {
      host: '127.0.0.1',
      port: Number(process.env.E2E_MYSQL_PORT),
      user: process.env.E2E_MYSQL_USER || 'root',
      password: process.env.E2E_MYSQL_PASSWORD || ''
    };
  }
  const server = { host: '127.0.0.1', port: PORT, user: 'root', password: '' };
  if (await answers(PORT)) return server;

  const data = path.join(HOME, 'mysql');
  const bin = ['/opt/homebrew/bin/mysqld', '/usr/local/bin/mysqld', '/usr/sbin/mysqld'].find((p) => fs.existsSync(p));
  if (!bin) throw new Error('MySQL is not installed. Run: brew install mysql');
  fs.mkdirSync(HOME, { recursive: true });
  if (!fs.existsSync(path.join(data, 'mysql.ibd'))) {
    fs.rmSync(data, { recursive: true, force: true });
    execFileSync(bin, ['--no-defaults', '--initialize-insecure', `--datadir=${data}`], { stdio: 'ignore' });
  }
  const log = fs.openSync(path.join(HOME, 'mysql.log'), 'a');
  // Safe-to-lose data, so skip the disk syncing that makes a real server slow.
  spawn(
    bin,
    ['--no-defaults', `--datadir=${data}`, `--port=${PORT}`, '--bind-address=127.0.0.1', `--socket=${HOME}/mysql.sock`,
      '--mysqlx=OFF', '--skip-log-bin', '--innodb-flush-log-at-trx-commit=0', '--innodb-doublewrite=0',
      '--innodb-buffer-pool-size=256M', '--max-connections=600', '--default-time-zone=+00:00',
      // Same as MySQL 8, which production runs: flat 102 has two owners, so its number is not unique.
      '--restrict-fk-on-non-standard-key=OFF'],
    { detached: true, stdio: ['ignore', log, log] }
  ).unref();
  for (let i = 0; i < 150; i++) {
    if (await answers(PORT)) return server;
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error(`The test database did not start. See ${HOME}/mysql.log`);
}
