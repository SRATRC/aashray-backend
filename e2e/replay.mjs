// The app on members' phones keeps sending what it always sent, also after the backend has changed.
// The app's own tests save every request they made and what came back (aashray-app/e2e/requests). This sends them again
// to a changed backend and says what the app would no longer understand.
//   npm run test:apps                 the app's main branch, and the versions members may still have
//   npm run test:apps -- <folder>     a folder with saved requests
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** What an answer is made of, without its values: { data: [{ bookingid: 'text', amount: 'number' }] }. A key with ? is not always there. */
export function shapeOf(x) {
  if (x === null || x === undefined) return 'nothing';
  if (Array.isArray(x)) return x.length ? [x.map(shapeOf).reduce(both)] : [];
  if (typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, shapeOf(v)]));
  return typeof x === 'string' ? 'text' : typeof x;
}
const plain = (x) => typeof x === 'object' && !Array.isArray(x);
function both(a, b) {
  if (typeof a === 'string' && typeof b === 'string') return [...new Set([...a.split('|'), ...b.split('|')])].sort().join('|');
  if (Array.isArray(a) && Array.isArray(b)) return a.length && b.length ? [both(a[0], b[0])] : a.length ? a : b;
  if (plain(a) && plain(b)) {
    const out = {};
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)].map((k) => k.replace(/\?$/, '')))) {
      const [x, y] = [a[k] ?? a[`${k}?`], b[k] ?? b[`${k}?`]];
      out[k in a && k in b ? k : `${k}?`] = x === undefined ? y : y === undefined ? x : both(x, y);
    }
    return out;
  }
  return 'anything';
}

/** What the app would miss in this answer. More than before is fine. */
export function missing(x, shape, at = '') {
  if (shape === 'anything' || shape === 'nothing') return [];
  if (Array.isArray(shape)) {
    if (!Array.isArray(x)) return [`${at || 'the answer'} is no longer a list`];
    if (shape.length && !x.length) return [`${at || 'the list'} is empty now`];
    return shape.length ? [...new Set(x.flatMap((y) => missing(y, shape[0], `${at}[]`)))] : [];
  }
  if (plain(shape)) {
    if (x === null || !plain(x)) return [`${at || 'the answer'} is ${Array.isArray(x) ? 'a list' : shapeOf(x)} now`];
    return Object.entries(shape).flatMap(([k, s]) => {
      const key = k.replace(/\?$/, '');
      const name = `${at}${at ? '.' : ''}${key}`;
      if (!(key in x)) return k.endsWith('?') ? [] : [`${name} is gone`];
      return missing(x[key], s, name);
    });
  }
  const now = shapeOf(x);
  return shape.split('|').includes(now) ? [] : [`${at || 'the answer'} was ${shape.replaceAll('|', ' or ')}, now ${typeof now === 'string' ? now : 'more than one value'}`];
}

const leaves = (x, at = []) => (x && typeof x === 'object' ? Object.entries(x).flatMap(([k, v]) => leaves(v, [...at, k])) : [[at, x]]);
const get = (x, at) => at.reduce((y, k) => y?.[k], x);
const inJson = (text) => JSON.stringify(text).slice(1, -1);
const swap = (x, names) => (x === undefined ? undefined : JSON.parse([...names].reduce((s, [from, to]) => s.replaceAll(inJson(from), inJson(to)), JSON.stringify(x))));

/** Turns a recording into what is saved: made-up names for the numbers the backend gives out, shapes instead of answers. */
export function pack(recording, world) {
  const fixed = JSON.stringify(world);
  const names = new Map();
  const steps = [];
  const sent = recording.map((s) => JSON.stringify([s.url, s.body, s.headers]));
  for (const [i, s] of recording.entries()) {
    if (s.url && s.status === undefined) continue; // the app left before the answer came
    const later = sent.slice(i + 1).join('\n');
    const earlier = sent.slice(0, i + 1).join('\n'); // what the app or the test made up itself stays as it is
    const keep = {};
    for (const [at, v] of leaves(s.response)) {
      if (typeof v !== 'string' || v.length < 8 || /\s|^\d{4}-\d\d-\d\d$/.test(v) || names.has(v) || fixed.includes(v) || earlier.includes(inJson(v)) || !later.includes(inJson(v))) continue;
      names.set(v, `{{${names.size + 1}}}`);
      keep[names.get(v)] = at;
    }
    const kept = Object.keys(keep).length ? { keep } : {};
    if (s.control) {
      const onlyLooks = /^\s*(select|show)\b/i.test(s.body?.sql || '');
      if (!onlyLooks || kept.keep) steps.push({ control: s.control, body: swap(s.body, names), ...kept });
    } else
      steps.push({ ask: swap(`${s.method} ${s.url}`, names), headers: swap(s.headers, names), body: swap(s.body, names), file: s.file, status: s.status, shape: shapeOf(s.response), ...kept });
  }
  return steps;
}

/** Sends saved requests to a freshly reset backend. Returns the ones whose answer the app would not understand. */
export async function replay(stack, steps) {
  await stack.control('POST /reset');
  const names = new Map();
  const wrong = [];
  for (const [i, s] of steps.entries()) {
    let answer;
    if (s.control) {
      try {
        answer = await stack.control(s.control, swap(s.body, names));
      } catch (e) {
        if (!s.loose) wrong.push({ step: i, ask: s.control, problems: [e.message.split('\n')[0]] });
        continue;
      }
    } else {
      const [method, url] = swap(s.ask, names).split(' ');
      const headers = { ...swap(s.headers, names), connection: 'close', ...(s.file ? { 'content-type': s.file.type } : s.body && { 'content-type': 'application/json' }) };
      const r = await fetch(stack.url + url, { method, headers, body: s.file ? Buffer.from(s.file.base64, 'base64') : s.body && JSON.stringify(swap(s.body, names)) });
      answer = await r.json().catch(() => null);
      if (!s.loose) {
        const problems = r.status !== s.status ? [`answered ${s.status} before, ${r.status} now${answer?.message ? `: ${answer.message}` : ''}`] : missing(answer, s.shape);
        if (problems.length) wrong.push({ step: i, ask: s.ask.replace(/\?.*/, ''), problems });
      }
    }
    for (const [name, at] of Object.entries(s.keep || {})) names.set(name, String(get(answer, at) ?? name));
  }
  return wrong;
}

/** Saved requests per app version: main as it is now, and each version released in the last months. */
function versions(clone, tip) {
  const git = (...a) => execFileSync('git', a, { cwd: clone, encoding: 'utf8', maxBuffer: 1 << 28 }).trim();
  const version = (commit) => git('show', `${commit}:app.config.js`).match(/^\s*version: '([\d.]+)'/m)?.[1];
  const list = [[`${version('HEAD')} (${tip})`, 'HEAD']];
  // The last commit before the number changed is the one that went to the stores with the old number.
  const changes = git('log', '--first-parent', '--since=6 months ago', "-G^ +version: '", '--format=%H', 'HEAD', '--', 'app.config.js').split('\n').filter(Boolean);
  for (const c of changes) list.push([version(`${c}^`), `${c}^`]);
  return list.map(([name, commit]) => {
    const files = git('ls-tree', '-r', '--name-only', commit, 'e2e/requests').split('\n').filter((f) => f.endsWith('.json'));
    return { name, flows: files.map((f) => JSON.parse(git('show', `${commit}:${f}`))) };
  });
}

async function main() {
  const { startStack } = await import('./stack.mjs');
  const folder = process.argv[2];
  let apps;
  if (folder) apps = [{ name: path.basename(folder), flows: fs.readdirSync(folder).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(folder, f)))) }];
  else {
    const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'app-'));
    const branch = process.env.APP_BRANCH || 'main';
    execFileSync('git', ['clone', '--quiet', '--no-checkout', '--single-branch', '--branch', branch, 'https://github.com/SRATRC/aashray-app', clone], { stdio: 'inherit' });
    apps = versions(clone, branch).filter((a) => a.flows.length);
    fs.rmSync(clone, { recursive: true, force: true });
  }
  if (!apps.length) return console.log(`${process.env.CI ? '::warning::' : ''}The app has no saved requests yet, so nothing was sent.`);

  const accepted = JSON.parse(fs.readFileSync(new URL('accepted.json', import.meta.url)));
  const queue = apps.flatMap((app) => app.flows.map((flow) => ({ app, flow })));
  const found = new Map();
  let sent = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, os.availableParallelism(), queue.length) }, async (_, n) => {
      const stack = await startStack({ port: Number(process.env.E2E_PORT || 9900) + 200 + n * 2 });
      for (let job; (job = queue.shift()); ) {
        const { app, flow } = job;
        sent += flow.steps.filter((s) => s.ask).length;
        for (const w of await replay(stack, flow.steps)) {
          const key = `${w.ask}: ${w.problems.join('; ')}`;
          if (!accepted.some((a) => key.startsWith(a.request))) found.set(key, [...(found.get(key) || []), `app ${app.name}, "${flow.flow}"`]);
        }
      }
      await stack.stop();
    })
  );
  console.log(`Sent ${sent} requests of ${apps.map((a) => `app ${a.name}`).join(', ')}.`);
  if (!found.size) return console.log('✓ The app still understands every answer.');
  for (const [key, where] of found) console.log(`✗ ${key}\n    ${[...new Set(where)].slice(0, 4).join('\n    ')}${where.length > 4 ? `\n    and ${where.length - 4} more` : ''}`);
  console.log('\nMembers with these versions would notice. Keep the old answer working, or, when it is safe, add the request and the reason to e2e/accepted.json.');
  process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
