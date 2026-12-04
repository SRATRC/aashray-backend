import { collectSecretValues } from './redact.js';
import { readPm2Processes } from './tools/processes.js';

const CACHE_MS = 60_000;
let cache = null;

// Every secret value this server knows: the env file, its own credentials, and the
// environment of each PM2 process. One list for the command output and the call record,
// so a value removed from one is removed from the other.
//
// Asking PM2 costs a process start and can take seconds when the server is in trouble, and
// every tool call asks for this list. So the promise is kept, not the result: calls that
// arrive together share one PM2 query, and for the next minute nobody waits at all.
export function knownSecrets() {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.secrets;
  const secrets = readPm2Processes()
    .catch(() => [])
    .then((processes) => collectSecretValues(processes))
    .catch((err) => {
      cache = null; // do not keep a failure for a minute
      throw err;
    });
  cache = { at: Date.now(), secrets };
  return secrets;
}
