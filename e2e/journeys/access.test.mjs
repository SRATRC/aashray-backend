// Who the server lets in. Every staff address is tried by every staff role and by someone who is not signed in, and the answer must be
// what e2e/access.json says. A page that hides a button is no protection; this is. (An address that checks people inside its own
// work, such as the bus coordinator's, shows as open here.)
// Changed it on purpose? ACCESS=write npm run test:journeys -- access    then check the difference in e2e/access.json and commit it.
import fs from 'node:fs';
import http from 'node:http';
import { assert, journey } from '../journey.mjs';

const FILE = new URL('../access.json', import.meta.url);
const STAFF = /^\/api\/v1\/(admin|coordinator)\//;

journey('Every staff address lets in exactly the roles it should', async ({ control, db, url, world }) => {
  const roles = (await db('SELECT DISTINCT role_name r FROM admin_roles')).map((x) => x.r).sort();
  const addresses = (await control('GET /routes')).filter((r) => STAFF.test(r.path)).map((r) => ({ ...r, method: r.method === 'ANY' ? 'GET' : r.method }));
  const login = async (username) => {
    const r = await fetch(`${url}/api/v1/admin/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: world.password }) });
    return (await r.json()).token;
  };
  const who = [['no sign-in'], ...(await Promise.all(roles.map(async (r) => [r, await login(r === 'superAdmin' ? 'admin' : r)])))];
  await control('POST /door-only');

  const agent = new http.Agent({ keepAlive: true, maxSockets: 24 });
  const knock = (method, path, token) =>
    new Promise((ok, fail) => {
      const req = http.request(url + path.replace(/:\w+\??/g, '1').replace(/\*/g, 'x'), { method, agent, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => res.resume().on('end', () => ok(res.statusCode)));
      req.on('error', fail).end();
    });
  const now = {};
  await Promise.all(
    addresses.map(async ({ method, path }) => {
      const inside = (await Promise.all(who.map(async ([name, token]) => (![401, 403].includes(await knock(method, path, token)) ? name : null)))).filter(Boolean);
      now[`${method} ${path.replace('/api/v1', '')}`] = inside.includes('no sign-in') ? 'everyone, also without signing in' : inside.length === roles.length ? 'all staff' : inside.length === roles.length - 1 && !inside.includes('kioskAdmin') ? 'all staff but the kiosk' : inside.join(' ') || 'nobody';
    })
  );
  agent.destroy();

  const sorted = Object.fromEntries(Object.entries(now).sort(([a], [b]) => a.localeCompare(b)));
  if (process.env.ACCESS === 'write') return fs.writeFileSync(FILE, `${JSON.stringify(sorted, null, 1)}\n`);
  const should = JSON.parse(fs.readFileSync(FILE));
  const wrong = [...new Set([...Object.keys(should), ...Object.keys(now)])].filter((a) => should[a] !== now[a]);
  assert.deepEqual(
    wrong.map((a) => `${a}: should let in ${should[a] || '(not in the list yet)'}, now lets in ${now[a] || '(the address is gone)'}`), [],
    'Who may use these addresses changed. Right? Then: ACCESS=write npm run test:journeys -- access'
  );
});
