import { collectSecretValues } from './redact.js';
import { readPm2Processes } from './tools/processes.js';

const CACHE_MS = 60_000;
let cache = null;

// Every secret value this server knows: the env file, its own credentials, and the
// environment of each PM2 process. One list for the command output and the call record,
// so a value removed from one is removed from the other. Asking PM2 costs a process
// start, so the list is kept for a minute.
export async function knownSecrets() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.secrets;
  const processes = await readPm2Processes().catch(() => []);
  cache = { at: Date.now(), secrets: collectSecretValues(processes) };
  return cache.secrets;
}
