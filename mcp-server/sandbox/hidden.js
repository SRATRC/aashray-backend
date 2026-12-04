import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_DIR, DB, ENV_FILE, PM2_HOME } from '../config.js';

// What run_readonly_command must not see. The command can read any file on the server, so a
// credential it could read would turn read access into write access: the database password,
// the payment keys, an SSH key. These paths are covered with empty mounts before it starts.

const FIXED = [
  '/etc/shadow', '/etc/shadow-', '/etc/gshadow', '/etc/gshadow-',
  '/etc/ssl/private',
  '/etc/mysql/debian.cnf',
  '/var/lib/mysql', '/var/lib/mysql-files', '/var/lib/mysql-keyring',
  '/var/lib/amazon', // SSM agent registration key
  '/var/lib/cloud/instances', // cloud-init user data
  '/run/cloud-init/instance-data-sensitive.json',
  '/var/crash', '/var/lib/systemd/coredump', // memory of crashed processes
  '/swapfile', '/swap.img',
];

const DIR_NAMES = new Set(['.ssh', '.aws', '.gnupg', '.docker', '.kube', '.azure', 'gcloud']);
const FILE_NAMES = new Set([
  '.credentials', '.credentials_rsaparams', // GitHub Actions runner
  '.netrc', '.npmrc', '.pgpass', '.my.cnf', '.mylogin.cnf', '.git-credentials', '.htpasswd',
  'dump.pm2', 'dump.pm2.bak', // every PM2 process's full environment
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519',
  'private_key.json', // Let's Encrypt account key: it can revoke or issue the site's certificates
]);
const FILE_RE = /^\.env(\..+)?$|^\..*_history$|^ssh_host_.*_key$|\.(pem|key|p12|pfx|ppk|jks|keystore)$/i;
const VISIBLE_FILES = new Set(['.env.example']);

const WALK_ROOTS = ['/home', '/root', '/etc', '/opt', '/srv', '/var/www', '/var/backups'];
const PRUNE = new Set(['node_modules', '.git', '.cache', '.npm', '.nvm']);
const PRUNE_PATHS = new Set(['/etc/ssl/certs', '/etc/ca-certificates']); // public certificates
const MAX_DEPTH = 12;
// A token in a remote URL, or the login the Actions runner keeps in the checkout during a deploy.
// Any user part in an http(s) URL counts: `https://<token>@host` has no password part.
const GIT_CREDENTIAL_RE = /https?:\/\/[^/\s@]+@|extraheader/i;
const GIT_CONFIG_NAMES = new Set(['.gitconfig', 'config.worktree']);
const MAX_HIDDEN = 1500;
const CACHE_MS = 60_000;
const DB_WAIT_MS = 3000;

function walk(dir, depth, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // gone, or not a folder
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    const secretName = !VISIBLE_FILES.has(entry.name) && (FILE_NAMES.has(entry.name) || FILE_RE.test(entry.name));
    if (entry.isDirectory()) {
      if (entry.name === '.git') hideGitLogin(full, out);
      if (DIR_NAMES.has(entry.name)) out.add(full);
      else if (!PRUNE.has(entry.name) && !PRUNE_PATHS.has(full) && depth < MAX_DEPTH) walk(full, depth + 1, out);
    } else if (entry.isFile()) {
      if (secretName) out.add(full);
      // `~/.config/git/config` is git's second user config file.
      else if (GIT_CONFIG_NAMES.has(entry.name) || (entry.name === 'config' && path.basename(dir) === 'git')) hideIfGitLogin(full, out);
    } else if (entry.isSymbolicLink() && (secretName || DIR_NAMES.has(entry.name))) {
      // The secret may live in a folder this walk never visits. Cover what the link points
      // to: that mount also covers the link, and every other link to the same file.
      try { out.add(fs.realpathSync(full)); } catch { /* dangling link */ }
    }
  }
}

function hideIfGitLogin(file, out) {
  try {
    if (GIT_CREDENTIAL_RE.test(fs.readFileSync(file, 'utf8'))) out.add(file);
  } catch { /* no such file */ }
}

// The walk does not go into .git, so its config files are checked here: the repository's
// own, and one for each extra worktree.
function hideGitLogin(gitDir, out) {
  hideIfGitLogin(path.join(gitDir, 'config'), out);
  hideIfGitLogin(path.join(gitDir, 'config.worktree'), out);
  try {
    for (const name of fs.readdirSync(path.join(gitDir, 'worktrees'))) {
      hideIfGitLogin(path.join(gitDir, 'worktrees', name, 'config.worktree'), out);
    }
  } catch { /* no extra worktrees */ }
}

// mysqld works from its data folder, wherever the config or a command-line flag put it.
function mysqlProcessDirs() {
  const dirs = [];
  let pids;
  try {
    pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return dirs;
  }
  for (const pid of pids) {
    try {
      const name = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      if (name === 'mysqld' || name === 'mariadbd') dirs.push(fs.readlinkSync(`/proc/${pid}/cwd`));
    } catch { /* exited while we looked */ }
  }
  return dirs;
}

function readConfigDataDirs(dir, depth, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory() && depth < 3) readConfigDataDirs(full, depth + 1, out);
    if (!entry.name.endsWith('.cnf')) continue;
    try {
      for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
        const m = line.match(/^\s*datadir\s*=\s*["']?([^"'#\s]+)/i);
        if (m) out.add(path.resolve(m[1]));
      }
    } catch { /* unreadable or a dangling link */ }
  }
}

const LOCAL_DB_HOSTS = new Set(['localhost', '127.0.0.1', '::1']);
let liveDataDir = null;

// Where MySQL keeps its files on THIS server. Config files and the running process answer
// even when the database does not; the live value is one more source. A database on another host has
// no folder here, so its answer is ignored.
export async function mysqlDataDirs(executeQuery) {
  const dirs = new Set(['/var/lib/mysql', ...mysqlProcessDirs()]);
  readConfigDataDirs('/etc/mysql', 0, dirs);
  if (process.env.MCP_MYSQL_DATA_DIR) dirs.add(path.resolve(process.env.MCP_MYSQL_DATA_DIR));
  if (executeQuery) {
    try {
      // The command tool matters most when the database is down, so do not wait long for it.
      const [row] = await Promise.race([
        executeQuery('SELECT @@datadir AS dir, @@hostname AS host'),
        new Promise((_, reject) => { setTimeout(() => reject(new Error('timeout')), DB_WAIT_MS).unref(); }),
      ]);
      if (row?.dir && (row.host === os.hostname() || LOCAL_DB_HOSTS.has(DB.host))) liveDataDir = path.resolve(row.dir);
    } catch { /* database down: keep the last answer */ }
  }
  if (liveDataDir) dirs.add(liveDataDir);
  return [...dirs].filter((d) => fs.existsSync(d));
}

function swapFiles() {
  try {
    return fs.readFileSync('/proc/swaps', 'utf8').split('\n').slice(1)
      .map((line) => line.split(/\s+/))
      .filter((f) => f[1] === 'file')
      .map((f) => f[0]);
  } catch {
    return [];
  }
}

// The Actions runner keeps each step's script and event payload here while a deploy runs.
function runnerTempDirs() {
  const out = [];
  let homes;
  try {
    homes = fs.readdirSync('/home', { withFileTypes: true });
  } catch {
    return out;
  }
  for (const home of homes) {
    if (!home.isDirectory()) continue;
    let entries;
    try {
      entries = fs.readdirSync(path.join('/home', home.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory() && entry.name.startsWith('actions-runner')) {
        out.push(path.join('/home', home.name, entry.name, '_work', '_temp'));
      }
    }
  }
  return out;
}

let cache = null;

export async function hiddenPaths(executeQuery) {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.paths;

  const found = new Set([...FIXED, ...swapFiles(), ...runnerTempDirs(), ...(await mysqlDataDirs(executeQuery))]);
  for (const sock of ['rpc.sock', 'pub.sock', 'interactor.sock']) found.add(path.join(PM2_HOME, sock));
  // The env file may sit outside every folder the walk visits, under any name.
  try { found.add(fs.realpathSync(ENV_FILE)); } catch { /* no env file */ }
  hideIfGitLogin('/etc/gitconfig', found);
  for (const root of new Set([...WALK_ROOTS, APP_DIR, PM2_HOME])) walk(root, 0, found);

  // Drop what is missing, and anything inside a folder that is hidden already.
  const existing = [...found].filter((p) => fs.existsSync(p)).sort();
  const paths = existing.filter((p) => !existing.some((dir) => p.startsWith(`${dir}/`)));

  if (paths.some((p) => p.includes('\n'))) throw new Error('A path that must be hidden has a line break in its name.');
  if (paths.length > MAX_HIDDEN) throw new Error(`${paths.length} paths to hide, over the limit of ${MAX_HIDDEN}.`);

  cache = { at: Date.now(), paths };
  return paths;
}
