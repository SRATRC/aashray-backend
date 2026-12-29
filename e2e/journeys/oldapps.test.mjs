// Calls that app versions already installed on people's phones still make. They must keep working.
// The bodies are the ones the late-2025 app sends.
import { assert, journey } from '../journey.mjs';
import { adhyayan, booking, stay } from './app.mjs';

const flatStatuses = async (db, from) => db('SELECT cardno, status, bookedBy FROM flat_booking WHERE checkin = ? ORDER BY cardno', [from]);

journey('The old flat screen books a member into an owner’s flat, and only the owner can', async ({ world, day, member, pay, db }) => {
  const { nitin, dev, asha } = world.people;
  const form = { startDay: day(5), endDay: day(7), mumukshus: [{ cardno: dev.cardno, mobno: dev.phone }] };
  assert.equal((await member('POST', `/stay/flat?cardno=${asha.cardno}`, form)).status, 404, 'she owns no flat');
  assert.deepEqual(await flatStatuses(db, day(5)), []);
  const res = await member('POST', `/stay/flat?cardno=${nitin.cardno}`, form);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.amount, 140000, 'the old app opens payment from this');
  await pay(res.body.data);
  assert.deepEqual((await flatStatuses(db, day(5))).map((b) => [b.cardno, b.status, b.bookedBy]), [[dev.cardno, 'pending checkin', nitin.cardno]]);
});

journey('The old flat screen books an owner’s guest', async ({ world, day, member, pay, db }) => {
  const { nitin } = world.people;
  const added = await member('POST', '/guest', { cardno: nitin.cardno, guests: [{ name: 'Flat Visitor', gender: 'M', mobno: '5888888802', type: 'friend' }] });
  const guests = added.body.guests.map((g) => g.cardno);
  const res = await member('POST', `/guest/flat?cardno=${nitin.cardno}`, { startDay: day(8), endDay: day(9), guests });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await pay(res.body.data);
  assert.deepEqual((await flatStatuses(db, day(8))).map((b) => [b.cardno, b.status]), [[guests[0], 'pending checkin']]);
  assert.equal((await member('POST', `/guest/flat?cardno=${nitin.cardno}`, { startDay: day(8), endDay: day(9), guests })).status, 400, 'not twice');
});

journey('The oldest booking address asks the member to update, and books nothing', async ({ world, day, member, db }) => {
  const { asha } = world.people;
  const count = async () => (await db('SELECT COUNT(*) n FROM room_booking'))[0].n;
  const before = await count();
  for (const address of ['/unified/booking', '/unified/validate']) {
    const res = await member('POST', address, booking(asha, stay(day, asha, 9, 10)));
    assert.equal(res.status, 410);
    assert.match(res.body.message, /update/i);
  }
  assert.equal(await count(), before);
});

journey('The old pay button still pays several waiting bookings at once', async ({ world, day, member, pay, db }) => {
  const { asha, bhavin } = world.people;
  const event = world.events.adhyayan;
  await member('POST', '/mumukshu/booking', booking(asha, stay(day, asha, 9, 10), adhyayan(event, asha)));
  const ids = (await db("SELECT bookingid FROM transactions WHERE cardno = ? AND status = 'pending'", [asha.cardno])).map((t) => t.bookingid);
  assert.equal(ids.length, 2);
  const payNow = (who, bookingids) => member('POST', '/razorpay/pay', { cardno: who.cardno, bookingids });
  assert.equal((await payNow(bhavin, ids)).status, 404, 'not someone else’s bookings');
  const res = await payNow(asha, ids);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.amount, 120000);
  await pay(res.body.data);
  assert.deepEqual((await db('SELECT status FROM transactions WHERE bookingid IN (?)', [ids])).map((t) => t.status), ['completed', 'completed']);
  assert.equal((await payNow(asha, ids)).status, 404, 'nothing left to pay');
});

journey('An old app still learns that an update is required; a new one gets the fuller answer', async ({ member, db }) => {
  const ask = async (query, headers) => (await member('GET', `/updates${query}`, undefined, headers));
  assert.equal((await ask('', {})).status, 400);
  assert.deepEqual((await ask('?os=ios')).body.data, { latestVersion: '1.0.0', mandatory: false, releaseNotes: 'First version' });
  await db("INSERT INTO updates (os, version, mandatory, releaseNotes, createdAt, updatedAt) VALUES ('ios', '2.0.0', 1, 'Please update', NOW() + INTERVAL 1 MINUTE, NOW())");
  const old = (await ask('?os=ios')).body.data;
  assert.deepEqual([old.latestVersion, old.mandatory], ['2.0.0', true]);
  assert.equal((await ask('?os=android')).body.data.latestVersion, '1.0.0', 'the other kind of phone is not affected');
  const current = (await ask('', { 'x-platform': 'ios', 'x-app-version': '2.0.0', 'x-os-version': '18.0' })).body.data;
  assert.notEqual(current.updateType, 'force');
  assert.ok('updateType' in current, JSON.stringify(current));
});
