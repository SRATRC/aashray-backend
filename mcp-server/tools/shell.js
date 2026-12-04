import { execFile, execFileSync, spawn } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { APP_DIR, SANDBOX_UID } from '../config.js';
import { QR_MARKER, cap, redactLogLine } from '../redact.js';
import { hiddenPaths } from '../sandbox/hidden.js';
import { knownSecrets } from '../secrets.js';
import { executeQuery } from './database.js';
import { errorResult } from './result.js';

const SCRIPT = fileURLToPath(new URL('../sandbox/ro-exec.sh', import.meta.url));
const TIMED_OUT = 124; // coreutils `timeout`
const KILLED = 137; // 128 + SIGKILL: the memory limit, or a signal

const DEFAULT_TIMEOUT_S = 20;
const MAX_TIMEOUT_S = 120;
const DEFAULT_MAX_CHARS = 20_000;
const MAX_MAX_CHARS = 100_000;
const RAW_LIMIT_BYTES = 4 * 1024 * 1024;
const HIDDEN_SHOWN = 25;
const MAX_IN_TOOL = 4; // one running, three waiting
const MEMORY_LIMIT = '512M';
const TASK_LIMIT = 128;
const STOP_WAIT_MS = 10_000;

// The service manager, not this process, holds the limits. One heavy command must not
// take the memory the database needs, and whatever it leaves behind dies with the service.
// The system call filter closes what a read-only mount cannot: a file handle opens a file
// without its path (so past a cover), a socket reaches a service, a lock blocks a host job.
const serviceProperties = (timeoutS, cwd) => [
  `MemoryMax=${MEMORY_LIMIT}`, 'MemorySwapMax=0', `TasksMax=${TASK_LIMIT}`, 'CPUWeight=20', 'IOWeight=20',
  'OOMPolicy=continue', 'KillSignal=SIGKILL', `RuntimeMaxSec=${timeoutS + 5}`,
  'SystemCallFilter=~open_by_handle_at flock socket io_uring_setup', 'SystemCallErrorNumber=EPERM',
  'SystemCallArchitectures=native', // no second system call table (32-bit) to go around the filter
  `WorkingDirectory=${cwd}`,
];

const clamp = (value, fallback, min, max) => Math.min(Math.max(min, parseInt(value, 10) || fallback), max);

// `getent` asks every account source the server uses, not only /etc/passwd. Exit 2: no such id.
function userIdHasAccount() {
  try {
    execFileSync('getent', ['passwd', String(SANDBOX_UID)], { stdio: 'ignore', timeout: 5000 });
    return true;
  } catch (err) {
    if (err.status === 2) return false;
    throw new Error(`Cannot check whether user id ${SANDBOX_UID} is free: ${err.message}`);
  }
}

// The Uid line holds the real, effective, saved and filesystem ids. The owner of /proc/<pid>
// is not enough: a process that turned off memory dumps shows there as root.
function userIdHasProcess() {
  for (const name of fs.readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    let status;
    try {
      status = fs.readFileSync(`/proc/${name}/status`, 'utf8');
    } catch {
      continue; // exited while we looked
    }
    const ids = status.match(/^Uid:\s+(.+)$/m)?.[1].split(/\s+/).map(Number) ?? [];
    if (ids.includes(SANDBOX_UID)) return true;
  }
  return false;
}

// The sandbox user id must belong to nobody else: the command may signal processes of its own user.
function unavailable() {
  if (process.platform !== 'linux') return 'run_readonly_command needs Linux.';
  if (process.getuid() !== 0) return 'run_readonly_command needs the MCP server to run as root: only root can build the read-only sandbox.';
  if (!fs.existsSync('/run/systemd/system')) return 'run_readonly_command needs systemd: it sets the memory limit and stops what a command leaves behind.';
  if (!Number.isInteger(SANDBOX_UID) || SANDBOX_UID < 1000) return 'MCP_SANDBOX_UID must be a whole number of 1000 or more.';
  if (userIdHasAccount()) return `User id ${SANDBOX_UID} belongs to an account on this server. Set MCP_SANDBOX_UID to an id that no account uses.`;
  return null;
}

let runCount = 0;

function runSandboxed(command, timeoutS, hidden) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const cwd = fs.existsSync(APP_DIR) ? APP_DIR : '/';
    const unit = `aashray-mcp-readonly-${++runCount}-${crypto.randomBytes(4).toString('hex')}`;
    const ready = `sandbox-ready-${crypto.randomBytes(8).toString('hex')}`;
    // The command's whole environment. Never this process's: it holds the secrets the sandbox hides.
    const env = {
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
      RO_TIMEOUT: String(timeoutS),
      RO_UID: String(SANDBOX_UID),
      RO_GID: String(SANDBOX_UID),
      RO_READY: ready,
    };
    // The command and the hidden paths go in on standard input, never on the command line:
    // systemd expands `$VAR` and `%` in a service's arguments, and an argument list has a size limit.
    const child = spawn(
      'systemd-run',
      [
        '--pipe', '--wait', '--collect', '--quiet', `--unit=${unit}`,
        ...serviceProperties(timeoutS, cwd).flatMap((property) => ['-p', property]),
        // `env -i` first: systemd would add its manager-wide environment, which this tool does not control.
        '--', 'env', '-i', ...Object.entries(env).map(([key, value]) => `${key}=${value}`),
        'unshare', '--mount', '--net', '--ipc', '--propagation', 'private', '--', 'bash', SCRIPT,
      ],
      { cwd: '/', env: { PATH: env.PATH }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child.stdin.on('error', () => {}); // the service died before it read its input
    child.stdin.end(`${Buffer.from(command).toString('base64')}\n${hidden.join('\n')}\n`);

    const chunks = { stdout: [], stderr: [] };
    let bytes = 0;
    let overflow = false;
    let stoppedByUs = false;
    // Killing systemd-run would leave the service running: stop the service itself.
    // If systemd does not answer either, give up on the launcher so the queue moves on.
    const stop = () => {
      execFile('systemctl', ['stop', `${unit}.service`], { timeout: STOP_WAIT_MS }, () => {});
      setTimeout(() => child.kill('SIGKILL'), STOP_WAIT_MS).unref();
    };
    const hardStop = setTimeout(() => { stoppedByUs = true; stop(); }, (timeoutS + 8) * 1000);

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
      reject(err.code === 'ENOENT' ? new Error('`systemd-run` is not installed.') : err);
    });
    child.on('close', (code, signal) => {
      clearTimeout(hardStop);
      const durationMs = Date.now() - started;
      // The script prints the ready line as its last setup step, after the privilege drop.
      // Lines before it are setup noise; lines after it are the command's own.
      const lines = Buffer.concat(chunks.stderr).toString('utf8').split('\n');
      const at = lines.indexOf(ready);
      const ran = at !== -1;
      resolve({
        ran,
        code,
        signal,
        overflow,
        // 137 past the limit: `timeout` had to use SIGKILL. Any other exit code is the command's own.
        timedOut: stoppedByUs || code === TIMED_OUT || (code === KILLED && durationMs >= timeoutS * 1000),
        durationMs,
        stdout: Buffer.concat(chunks.stdout).toString('utf8'),
        stderr: (ran ? lines.slice(at + 1) : lines).join('\n'),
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

// One command at a time, so the limits above are the limits for the whole tool.
let queue = Promise.resolve();
let waiting = 0;
function oneAtATime(task) {
  if (waiting >= MAX_IN_TOOL) return Promise.reject(new Error(`Busy: ${waiting} commands are already running or waiting. Try again shortly.`));
  waiting += 1;
  const run = queue.then(task, task).finally(() => { waiting -= 1; });
  queue = run.catch(() => {});
  return run;
}

const runReadonlyCommand = {
  name: 'run_readonly_command',
  description:
    'Runs one shell command on the production server and returns what it printed. The command can READ everything on the server and CHANGE nothing: every filesystem is read-only for it, it runs as a user with no rights except "read any file", and it has no network. ' +
    'Use it for what the other tools do not cover: disk usage (`du -xh --max-depth=2 / | sort -h | tail -30`), the system journal including the boot before a restart (`journalctl -b -1 -n 200 --no-pager`), the kernel log, where out-of-memory kills show (`journalctl -k -b -1 --no-pager | tail -50`), all processes (`ps aux --sort=-%mem | head`), the log of one service (`journalctl -u nginx -n 100 --no-pager`), which services run (`ps -eo unit,pid,args | grep service`), unit files, web-server config and logs, cron, and any file (`cat`, `grep`, `ls -la`, `find`). ' +
    'Pipes, `&&`, quoting and `cd` work as in bash. It starts in the deployed checkout; run `git` from there, not from a sub-folder. ' +
    'Not available by design: writing, deleting, restarting, `sudo`, network calls, sockets, file locks, `systemctl`, `dmesg`, PM2 commands (use get_processes) and the MySQL client (use query_db). Secret files are hidden: env files, private keys, the PM2 saved environment, shell histories and the MySQL data folder read as empty, and known secret values are removed from the output. `hidden` in the result lists what was covered; for the size of the MySQL folder use get_server_health. ' +
    `Limits: one command at a time, ${MEMORY_LIMIT} of memory (a command over it is killed, exit 137), ${TASK_LIMIT} processes. Each output line is cut at 2000 characters and the whole output at \`maxChars\`: narrow it with \`head\`, \`tail\` or \`grep\`.`,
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
        if (userIdHasProcess()) {
          throw new Error(`A process already runs as user id ${SANDBOX_UID}. The command could signal it, so nothing was run. Set MCP_SANDBOX_UID to an id that nothing uses.`);
        }
        const hidden = await hiddenPaths(executeQuery);
        const secrets = await knownSecrets();

        const run = await runSandboxed(command, timeoutS, hidden);
        const stderr = redact(run.stderr, secrets);
        if (!run.ran) return errorResult(new Error(`The sandbox did not start, so the command did not run. ${cap(stderr, 2000)}`));

        const stdout = redact(run.stdout, secrets);
        const status = run.overflow
          ? `stopped: more than ${RAW_LIMIT_BYTES / 1048576} MB of output`
          : run.timedOut
            ? `stopped after ${timeoutS}s (timeout)`
            : run.code === null ? `killed by ${run.signal}`
              : run.code === KILLED ? `exit ${KILLED} (killed: over the ${MEMORY_LIMIT} memory limit, or by a signal)` : `exit ${run.code}`;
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
