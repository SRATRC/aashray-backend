// Finds a table or column the code expects but the live database would not have after a deploy.
// It builds the database of the branch this change goes into, runs the new migrations on it, and compares
// the result with what the changed models describe.
//   npm run test:database                 against origin/dev
//   npm run test:database -- <commit>     against another commit
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mysqlServer } from './mysql.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();

// Second role: this same file, started inside a copy of the code, creates that copy's tables and runs migrations on them.
if (process.env.CHECK_DB_CODE) {
  const code = process.env.CHECK_DB_CODE;
  const load = (f) => import(pathToFileURL(path.join(code, f)).href);
  const { default: sequelize } = await load('config/database.js');
  sequelize.options.logging = false;
  for (const f of fs.readdirSync(path.join(code, 'models')).filter((x) => x.endsWith('.model.js'))) await load(`models/${f}`);
  if (fs.existsSync(path.join(code, 'models/associations.js'))) await load('models/associations.js');
  await sequelize.sync({ logging: false });
  const { default: Sequelize } = await import('sequelize');
  for (const f of process.argv.slice(2)) {
    try {
      await (await import(pathToFileURL(f).href)).default.up(sequelize.getQueryInterface(), Sequelize);
    } catch (e) {
      // The models were ahead of the migrations before this change; this migration catches up.
      if (/Duplicate (column|key) name|already exists/i.test(e.message)) continue;
      console.error(`${path.basename(f)}: ${e.message}`);
      process.exit(3);
    }
  }
  process.exit(0);
}

const wanted = process.argv[2] || process.env.E2E_BASE || 'origin/dev';
const base = git('merge-base', 'HEAD', wanted);
const changed = [...new Set([...git('diff', '--name-only', base).split('\n'), ...git('ls-files', '--others', '--exclude-standard').split('\n')])].filter((f) => /^(models|migrations)\/.*\.js$/.test(f));
if (!changed.length) {
  console.log('✓ No table changed.');
  process.exit(0);
}
const before = new Set(git('ls-tree', '-r', '--name-only', base, 'migrations').split('\n'));
const migrations = fs.readdirSync(path.join(ROOT, 'migrations')).filter((f) => f.endsWith('.js') && !before.has(`migrations/${f}`)).sort();

const server = await mysqlServer();
const old = fs.mkdtempSync(path.join(os.tmpdir(), 'models-before-'));
execFileSync('tar', ['-x', '-C', old], { input: execFileSync('git', ['archive', base, 'models', 'config', 'package.json'], { cwd: ROOT, maxBuffer: 1 << 28 }) });
fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(old, 'node_modules'));

const mysql = await import('mysql2/promise');
const db = await mysql.createConnection({ host: server.host, port: server.port, user: server.user, password: server.password });
const build = async (name, code, files = []) => {
  await db.query(`DROP DATABASE IF EXISTS ${name}`);
  await db.query(`CREATE DATABASE ${name}`);
  const { status, stderr } = spawnSync(process.execPath, [import.meta.filename, ...files], {
    cwd: code, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'prod', CHECK_DB_CODE: code, DB_NAME: name, DB_HOST: server.host, DB_PORT: String(server.port), DB_USERNAME: server.user, DB_PASSWORD: server.password }
  });
  if (status) throw new Error(stderr.trim());
};
const read = async (name) => {
  const [columns] = await db.query(
    'SELECT table_name AS t, column_name AS c, column_type AS type, is_nullable AS nullable, column_default AS d, extra AS extra FROM information_schema.columns WHERE table_schema = ?', [name]);
  const [unique] = await db.query(
    'SELECT table_name AS t, GROUP_CONCAT(column_name ORDER BY seq_in_index) AS c FROM information_schema.statistics WHERE table_schema = ? AND non_unique = 0 GROUP BY table_name, index_name', [name]);
  return {
    all: new Map([
      ...columns.map((x) => [`${x.t}.${x.c}`, `${x.type}${x.nullable === 'NO' ? ', never empty' : ''}`]),
      ...unique.map((x) => [`${x.t}: one row per ${x.c.replaceAll(',', ' + ')}`, 'yes'])
    ]),
    mustBeFilled: columns.filter((x) => x.nullable === 'NO' && x.d === null && !x.extra).map((x) => `${x.t}.${x.c}`)
  };
};

const problems = [];
try {
  await Promise.all([build('e2e_live_after', old, migrations.map((f) => path.join(ROOT, 'migrations', f))), build('e2e_models', ROOT)]);
  const [live, models] = await Promise.all([read('e2e_live_after'), read('e2e_models')]);
  for (const [name, type] of models.all)
    if (!live.all.has(name)) problems.push(`${name} is in the models (${type}), but no migration adds it.`);
    else if (live.all.get(name) !== type) problems.push(`${name}: the models say ${type}, the database would have ${live.all.get(name)}.`);
  for (const name of live.mustBeFilled) if (!models.all.has(name)) problems.push(`${name} must be filled in every new row, but the models do not know it, so saving fails.`);
} catch (e) {
  problems.push(`A new migration does not run. ${e.message}`);
} finally {
  await db.query('DROP DATABASE IF EXISTS e2e_live_after');
  await db.query('DROP DATABASE IF EXISTS e2e_models');
  await db.end();
  fs.rmSync(old, { recursive: true, force: true });
}
if (!problems.length) console.log(`✓ The models and the database agree after ${migrations.length || 'no'} new migration${migrations.length === 1 ? '' : 's'}.`);
else {
  console.log(`After a deploy the code and the database would not agree:\n${problems.map((p) => `  ✗ ${p}`).join('\n')}`);
  process.exitCode = 1;
}
