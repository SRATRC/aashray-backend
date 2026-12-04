import { spawn } from 'child_process';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { APP_DIR, SANDBOX_UID } from '../config.js';
import { QR_MARKER, cap, collectSecretValues, redactLogLine } from '../redact.js';
import { hiddenPaths } from '../sandbox/hidden.js';
import { executeQuery } from './database.js';
import { readPm2Processes } from './processes.js';
import { errorResult } from './result.js';

const SCRIPT = fileURLToPath(new URL('../sandbox/ro-exec.sh', import.meta.url));
const SETUP_FAILED = 97; // ro-exec.sh: the sandbox could not be built, the command did not run
const TIMED_OUT = 124; // coreutils `timeout`

const DEFAULT_TIMEOUT_S = 20;
const MAX_TIMEOUT_S = 120;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_MAX_CHARS = 100_000;
const RAW_LIMIT_BYTES = 4 * 1024 * 1024;
const HIDDEN_SHOWN = 25;

const clamp = (value, fallback, min, max) => Math.min(Math.max(min, parseInt(value, 10) || fallback), max);

// The sandbox user id must belong to nobody else: the command may signal processes of
// its own user, and we kill every process of that user after each run.
function userIdTaken() {
  try {
    return fs.readFileSync('/etc/passwd', 'utf8').split('\n').some((line) => Number(line.split(':')[2]) === SANDBOX_UID);
  } catch {
    return false;
  }
}

function killLeftovers() {
  let pids;
  try {
    pids = fs.readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  } catch {
    return;
  }
  for (const pid of pids) {
    try {
      if (fs.statSync(`/proc/${pid}`).uid === SANDBOX_UID) process.kill(Number(pid), 'SIGKILL');
    } catch { /* already gone */ }
  }
}

function unavailable() {
  if (process.platform !== 'linux') return 'run_readonly_command needs Linux.';
  if (process.getuid() !== 0) return 'run_readonly_command needs the MCP server to run as root: only root can build the read-only sandbox.';
  if (!Number.isInteger(SANDBOX_UID) || SANDBOX_UID < 1000) return 'MCP_SANDBOX_UID must be a whole number of 1000 or more.';
  if (userIdTaken()) return `User id ${SANDBOX_UID} belongs to an account on this server. Set MCP_SANDBOX_UID to an id that no account uses.`;
  return null;
}

function runSandboxed(command, timeoutS, hidden) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const cwd = fs.existsSync(APP_DIR) ? APP_DIR : '/';
    const child = spawn(
      'unshare',
      ['--mount', '--net', '--ipc', '--propagation', 'private', '--', 'bash', SCRIPT, command],
      {
        cwd,
        // Never this process's environment: it holds the secrets the sandbox hides.
        env: {
          PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
          HOME: '/nonexistent',
          LANG: 'C.UTF-8',
          TERM: 'dumb',
          PAGER: 'cat',
          SYSTEMD_PAGER: '',
          SYSTEMD_COLORS: '0',
          GIT_OPTIONAL_LOCKS: '0',
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'safe.directory',
          GIT_CONFIG_VALUE_0: '*',
          // git looks for the repository with access(), which ignores the read-any-file
          // capability and stops at /home/<user> (mode 750). A relative path needs no lookup.
          ...(fs.existsSync(`${cwd}/.git`) ? { GIT_DIR: '.git' } : {}),
          RO_HIDE: hidden.join('\n'),
          RO_TIMEOUT: String(timeoutS),
          RO_UID: String(SANDBOX_UID),
          RO_GID: String(SANDBOX_UID),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: true, // own process group, so one signal stops the whole tree
      },
    );

    const chunks = { stdout: [], stderr: [] };
    let bytes = 0;
    let overflow = false;
    let killedByUs = false;
    const stop = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const hardStop = setTimeout(() => { killedByUs = true; stop(); killLeftovers(); }, (timeoutS + 5) * 1000);

    for (const stream of ['stdout', 'stderr']) {
      child[stream].on('data', (chunk) => {
        if (overflow) return;
        bytes += chunk.length;
        if (bytes > RAW_LIMIT_BYTES) {
          overflow = true;
          stop();
          return;
        }
        chunks[stream].push(chunk);
      });
    }

    child.on('error', (err) => {
      clearTimeout(hardStop);
      reject(err.code === 'ENOENT' ? new Error('`unshare` is not installed (package util-linux).') : err);
    });
    // A process the command detached keeps the output pipes open; `close` waits for them.
    child.on('exit', killLeftovers);
    child.on('close', (code, signal) => {
      clearTimeout(hardStop);
      resolve({
        code,
        signal,
        overflow,
        timedOut: killedByUs || code === TIMED_OUT,
        durationMs: Date.now() - started,
        stdout: Buffer.concat(chunks.stdout).toString('utf8'),
        stderr: Buffer.concat(chunks.stderr).toString('utf8'),
      });
    });
  });
}

function redact(text, secrets) {
  const out = [];
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const safe = redactLogLine(line, secrets);
    if (safe === QR_MARKER && out[out.length - 1] === QR_MARKER) continue;
    out.push(safe);
  }
  return out.join('\n');
}

// One command at a time: runs share the sandbox user, and a run ends by killing that user's processes.
let queue = Promise.resolve();
function oneAtATime(task) {
  const run = queue.then(task, task);
  queue = run.catch(() => {});
  return run;
}

const runReadonlyCommand = {
  name: 'run_readonly_command',
  description:
    'Runs one shell command on the production server and returns what it printed. The command can READ everything on the server and CHANGE nothing: every filesystem is read-only for it, it runs as a user with no rights except "read any file", and it has no network. ' +
    'Use it for what the other tools do not cover: disk usage (`du -xh --max-depth=2 / | sort -h | tail -30`), the system journal including the boot before a restart (`journalctl -b -1 -n 200 --no-pager`), the kernel log, where out-of-memory kills show (`journalctl -k -b -1 --no-pager | tail -50`), all processes (`ps aux --sort=-%mem | head`), the log of one service (`journalctl -u nginx -n 100 --no-pager`), which services run (`ps -eo unit,pid,args | grep service`), unit files, web-server config and logs, cron, and any file (`cat`, `grep`, `ls -la`, `find`). ' +
    'Pipes, `&&`, quoting and `cd` work as in bash. It starts in the deployed checkout; run `git` from there, not from a sub-folder. ' +
    'Not available by design: writing, deleting, restarting, `sudo`, network calls, `systemctl`, `dmesg`, PM2 commands (use get_processes) and the MySQL client (use query_db). Secret files are hidden: env files, private keys, the PM2 saved environment, shell histories and the MySQL data folder read as empty, and known secret values are removed from the output. `hidden` in the result lists what was covered; for the size of the MySQL folder use get_server_health. ' +
    'Runs one command at a time. Output is cut at `maxChars`: narrow it with `head`, `tail` or `grep`.',
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'The bash command line to run.' },
      timeoutSeconds: { type: 'integer', default: DEFAULT_TIMEOUT_S, minimum: 1, maximum: MAX_TIMEOUT_S, description: `Stop the command after this many seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).` },
      maxChars: { type: 'integer', default: DEFAULT_MAX_CHARS, minimum: 200, maximum: MAX_MAX_CHARS, description: `Cut the output after this many characters (default ${DEFAULT_MAX_CHARS}, max ${MAX_MAX_CHARS}).` },
    },
    required: ['command'],
    additionalProperties: false,
  },
  handler: async ({ command, timeoutSeconds, maxChars } = {}) => {
    try {
      if (typeof command !== 'string' || !command.trim()) return errorResult(new Error('`command` is required.'));
      if (command.includes('\0')) return errorResult(new Error('`command` must not contain a NUL character.'));
      const reason = unavailable();
      if (reason) return errorResult(new Error(reason));

      const timeoutS = clamp(timeoutSeconds, DEFAULT_TIMEOUT_S, 1, MAX_TIMEOUT_S);
      const limit = clamp(maxChars, DEFAULT_MAX_CHARS, 200, MAX_MAX_CHARS);

      return await oneAtATime(async () => {
        const hidden = await hiddenPaths(executeQuery);
        const processes = await readPm2Processes().catch(() => []);
        const secrets = collectSecretValues(processes);

        killLeftovers();
        const run = await runSandboxed(command, timeoutS, hidden);
        const stderr = redact(run.stderr, secrets);
        if (run.code === SETUP_FAILED) return errorResult(new Error(`The command did not run. ${stderr}`));

        const stdout = redact(run.stdout, secrets);
        const status = run.timedOut
          ? `stopped after ${timeoutS}s (timeout)`
          : run.overflow
            ? `stopped: more than ${RAW_LIMIT_BYTES / 1048576} MB of output`
            : run.code === null ? `killed by ${run.signal}` : `exit ${run.code}`;
        const shown = hidden.slice(0, HIDDEN_SHOWN);
        const parts = [
          `${status} · ${run.durationMs} ms`,
          `--- stdout\n${cap(stdout, limit)}`,
          stderr ? `--- stderr\n${cap(stderr, Math.min(limit, 4000))}` : null,
          `--- hidden (${hidden.length} paths read as empty)\n${shown.join('\n')}${hidden.length > shown.length ? `\n… and ${hidden.length - shown.length} more` : ''}`,
        ];
        return { content: [{ type: 'text', text: parts.filter(Boolean).join('\n') }] };
      });
    } catch (err) {
      return errorResult(err);
    }
  },
};

export const shellTools = [runReadonlyCommand];
