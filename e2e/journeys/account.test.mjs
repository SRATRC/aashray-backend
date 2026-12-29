// A member's own account: signing in, passwords, profile and photo, guests, WiFi, repairs and support.
import { assert, journey } from '../journey.mjs';
import { emailOf, mailTo, told, whatsappTo } from './app.mjs';

const signIn = (member, who, password, token = 'ExponentPushToken[phone]') =>
  member('POST', '/client/verifyAndLogin', { mobno: who.phone, password, token });
const card = async (db, who) => (await db('SELECT * FROM card_db WHERE cardno = ?', [who.cardno]))[0];

journey('Only the right password signs a member in, and signing out stops notifications to that phone', async ({ world, member, db }) => {
  const { asha, nitin } = world.people;
  assert.equal((await signIn(member, asha, 'not-it')).status, 404);
  assert.equal((await card(db, asha)).token, null, 'a wrong password must not take over notifications');
  assert.equal((await signIn(member, { phone: '5999999999' }, world.password)).status, 404);

  const res = await signIn(member, asha, world.password);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.data.cardno, res.body.data.password, res.body.data.isFlatOwner], [asha.cardno, '', false]);
  assert.equal((await card(db, asha)).token, 'ExponentPushToken[phone]');
  assert.equal((await signIn(member, nitin, world.password, 'ExponentPushToken[nitin]')).body.data.isFlatOwner, true);

  assert.equal((await member('GET', `/client/logout?cardno=${asha.cardno}`)).status, 200);
  assert.equal((await card(db, asha)).token, null);
});

journey('A member changes the password, but only with the old one', async ({ world, member, sent }) => {
  const { asha } = world.people;
  const change = (current_password, new_password) => member('POST', '/client/updatePassword', { cardno: asha.cardno, current_password, new_password });
  assert.ok((await change('not-it', 'Fresh@456')).status >= 400);
  assert.equal((await signIn(member, asha, world.password)).status, 200);

  const res = await change(world.password, 'Fresh@456');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.password, '');
  assert.equal((await signIn(member, asha, world.password)).status, 404);
  assert.equal((await signIn(member, asha, 'Fresh@456')).status, 200);
  const s = await sent((s) => whatsappTo(s, asha).length);
  assert.ok(told(s, asha, asha.name), 'she is told her password changed');
});

journey('A forgotten password is replaced and sent to the member’s own email and WhatsApp', async ({ world, member, sent }) => {
  const { asha } = world.people;
  assert.equal((await member('POST', '/client/forgotPassword', { mobno: '5999999999' })).status, 404);
  const res = await member('POST', '/client/forgotPassword', { mobno: asha.phone });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const s = await sent((s) => whatsappTo(s, asha).length && mailTo(s, emailOf(world, asha)).length);
  const temporary = whatsappTo(s, asha)[0].text[0];
  assert.ok(mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Temporary Password' && m.body.includes(temporary)));
  assert.equal((await signIn(member, asha, world.password)).status, 404, 'the old one no longer works');
  assert.equal((await signIn(member, asha, temporary)).status, 200);
});

journey('A new member fills in the profile and is told what changed; some things cannot be changed', async ({ world, member, db, sent }) => {
  const { nisha, asha } = world.people;
  const form = {
    cardno: nisha.cardno, issuedto: nisha.name, gender: 'F', dob: '2001-02-03', address: '2 New Lane', mobno: nisha.phone,
    idType: 'PAN', idNo: 'ZZZZZ9999Z', email: 'nisha@example.invalid', country: 'India', state: 'Maharashtra', city: 'Pune', pin: '411001', center: 'Pune'
  };
  const res = await member('PUT', '/profile', { ...form, res_status: 'PR', credits: { room: 99999 } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const mine = await card(db, nisha);
  assert.deepEqual([mine.city, mine.email, mine.res_status, mine.credits], ['Pune', 'nisha@example.invalid', 'MUMUKSHU', null]);
  const s = await sent((s) => whatsappTo(s, nisha).length);
  assert.ok(whatsappTo(s, nisha).some((m) => m.text.some((t) => t.includes('City') && t.includes('Email'))));

  assert.ok((await member('PUT', '/profile', { ...form, mobno: asha.phone })).status >= 400, 'another member’s number');
  assert.equal(String((await card(db, nisha)).mobno), nisha.phone);
  assert.equal((await member('PUT', '/profile', { ...form, cardno: '0000000000' })).status, 404);
  const seen = await member('GET', `/profile?cardno=${nisha.cardno}`);
  assert.equal(seen.body.data.city, 'Pune');
  assert.equal(seen.body.data.password, undefined, 'the profile never carries the password');
});

journey('A profile photo is saved; a file that is not a picture or is too big is refused', async ({ world, db, url }) => {
  const { asha } = world.people;
  const send = async (bytes, type, name) => {
    const body = new FormData();
    body.append('image', new Blob([bytes], { type }), name);
    const r = await fetch(`${url}/api/v1/profile/upload?cardno=${asha.cardno}`, { method: 'POST', body });
    return { status: r.status, body: await r.json() };
  };
  const before = (await card(db, asha)).pfp;
  assert.equal((await send('hello', 'text/plain', 'note.txt')).status, 400);
  assert.equal((await send(new Uint8Array(3 * 1024 * 1024 + 1), 'image/jpeg', 'huge.jpg')).status, 400);
  assert.equal((await card(db, asha)).pfp, before);
  const res = await send(new Uint8Array([255, 216, 255, 217]), 'image/jpeg', 'me.jpg');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.data, /\.jpg$/);
  assert.equal((await card(db, asha)).pfp, res.body.data);
});

journey('A member adds a guest, who gets their own card', async ({ world, member, db, sent }) => {
  const { asha, dev, tara } = world.people;
  const guest = { name: 'Mira Visitor', gender: 'F', mobno: '5888888801', type: 'friend' };
  const res = await member('POST', '/guest', { cardno: asha.cardno, guests: [guest] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const [{ cardno }] = res.body.guests;
  const [made] = await db('SELECT issuedto, res_status FROM card_db WHERE cardno = ?', [cardno]);
  assert.deepEqual([made.issuedto, made.res_status], ['Mira Visitor', 'GUEST']);
  const s = await sent((s) => s.whatsapp.length);
  assert.ok(told(s, { phone: guest.mobno }, guest.name, cardno));

  const list = await member('GET', `/guest?cardno=${asha.cardno}`);
  assert.ok(JSON.stringify(list.body).includes(cardno) && JSON.stringify(list.body).includes(tara.cardno));
  assert.equal((await member('GET', `/guest/check/${guest.mobno}?cardno=${asha.cardno}`)).body.data.cardno, cardno);
  assert.equal((await member('GET', `/guest/check/${dev.phone}?cardno=${asha.cardno}`)).status, 401, 'a member is not a guest');
  assert.ok((await member('POST', '/guest', { cardno: asha.cardno, guests: [{ ...guest, mobno: dev.phone }] })).status >= 400, 'a number already in use');
});

journey('One WiFi code per stay, and none without a stay', async ({ world, member, staff, db }) => {
  const { asha, hetal } = world.people;
  const mine = async (who) => (await member('GET', `/wifi?cardno=${who.cardno}`)).body.data;
  const get = (who) => member('GET', `/wifi/generate?cardno=${who.cardno}`);
  assert.equal((await get(asha)).status, 404, 'she is not staying');
  assert.equal((await get(hetal)).status, 404, 'not before check-in');
  assert.deepEqual(await mine(hetal), []);

  const checkin = await staff('roomAdmin')('PUT', `/admin/stay/checkin/${world.bookings.hetalStay}`);
  assert.equal(checkin.status, 200, JSON.stringify(checkin.body));
  const res = await get(hetal);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.match(res.body.data, /^WIFI-/);
  assert.deepEqual((await mine(hetal)).map((c) => c.password), [res.body.data]);
  assert.equal((await get(hetal)).status, 400, 'one only');
  assert.equal((await db("SELECT COUNT(*) n FROM wifi_pwd WHERE cardno = ?", [hetal.cardno]))[0].n, 1);
});

journey('A permanent WiFi code is asked for, approved by staff, shown to the member and can be reset', async ({ world, member, staff, sent }) => {
  const { asha, dev } = world.people;
  const ask = () => member('POST', '/wifi/permanent', { cardno: asha.cardno, deviceType: 'Mobile' });
  const mine = async () => (await member('GET', `/wifi/permanent?cardno=${asha.cardno}`)).body.data;
  assert.ok((await ask()).status < 300);
  assert.equal((await ask()).status, 400, 'one request at a time');
  const [{ id }] = await mine();

  const desk = staff('wifiAdmin');
  assert.equal((await desk('PUT', `/admin/wifi/permanent/${id}`, { action: 'approved' })).status, 400, 'approval needs a code');
  const res = await desk('PUT', `/admin/wifi/permanent/${id}`, { action: 'approved', permanent_code: 'PERM-777', ssid: 'Aashray' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal((await mine())[0].code, 'PERM-777');
  const approved = (s) => whatsappTo(s, asha).some((m) => m.template.startsWith('per_wf_code_req_cnf') && m.text.includes(asha.name));
  assert.ok(approved(await sent(approved)), 'she is told it is ready');

  assert.equal((await member('POST', '/wifi/permanent/reset', { id, cardno: dev.cardno })).status, 404, 'not someone else’s');
  assert.equal((await member('POST', '/wifi/permanent/reset', { id, cardno: asha.cardno })).status, 200);
  assert.ok((await ask()).status < 300, 'after a reset she may ask again');
});

journey('A repair request needs the member to be here, reaches the department and shows its progress', async ({ world, member, staff, db, sent }) => {
  const { asha, vikram, rohan } = world.people;
  const raise = (who, department = 'Electrical') =>
    member('POST', '/maintenance/request', { cardno: who.cardno, department, work_detail: 'Light flickers', area_of_work: 'Room 21A' });
  const count = async (who) => (await db('SELECT COUNT(*) n FROM maintenance_db WHERE requested_by = ?', [who.cardno]))[0].n;
  assert.equal((await raise(asha)).status, 400, 'she is not checked in');
  assert.equal(await count(asha), 0);
  const before = await count(vikram);
  assert.ok((await raise(vikram, 'Gardening')).status >= 400, 'an unknown department');
  assert.equal(await count(vikram), before, 'nothing saved for an unknown department');
  assert.equal((await raise(rohan)).status, 201, 'a resident needs no stay');

  assert.equal((await raise(vikram)).status, 201);
  const s = await sent((s) => whatsappTo(s, vikram).length && mailTo(s, emailOf(world, vikram)).length);
  assert.ok(told(s, vikram, vikram.name, 'Electrical', 'Light flickers'));
  assert.ok(mailTo(s, emailOf(world, vikram)).some((m) => String(m.cc).includes('Electrical@example.invalid')), 'the department is copied in');

  const [{ bookingid }] = await db("SELECT bookingid FROM maintenance_db WHERE requested_by = ? AND work_detail = 'Light flickers'", [vikram.cardno]);
  const done = await staff('electricalAdmin')('PUT', '/admin/maintenance/update', { bookingid, status: 'closed', comments: 'Tube changed' });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  const seen = await member('GET', `/maintenance?cardno=${vikram.cardno}&page=1&status=closed`);
  assert.deepEqual(seen.body.data.map((r) => [r.bookingid, r.comments]), [[bookingid, 'Tube changed']]);
});

journey('A support request is saved against the member who sent it', async ({ world, member, db }) => {
  const { dev } = world.people;
  const send = (cardno) => member('POST', '/support', { cardno, service: 'Raj Pravas', issue: 'My pickup point is wrong' });
  assert.equal((await send('0000000000')).status, 404);
  assert.equal((await send(dev.cardno)).status, 201);
  const rows = await db("SELECT issued_by FROM support_tickets WHERE issue = 'My pickup point is wrong'");
  assert.deepEqual(rows.map((r) => r.issued_by), [dev.cardno]);
});
