// An Adhyayan or Utsav booked together with a stay, meals and a ride: one payment, and all or nothing.
import { assert, journey } from '../journey.mjs';
import { RC, adhyayan, booking, emailOf, mailTo, meals, stay, told, trip, utsav } from './app.mjs';

const DADAR = 'Dadar (Swaminarayan Temple)';
const TABLES = ['room_booking', 'food_db', 'travel_db', 'shibir_booking_db', 'utsav_booking', 'transactions'];
const everything = async (db) => {
  const counts = {};
  for (const t of TABLES) counts[t] = (await db(`SELECT COUNT(*) n FROM ${t}`))[0].n;
  return counts;
};
const added = (before, after) => Object.fromEntries(TABLES.map((t) => [t, after[t] - before[t]]).filter(([, n]) => n));
const seatsLeft = async (db, table, event) => (await db(`SELECT available_seats n FROM ${table} WHERE id = ?`, [event.id]))[0].n;
const statuses = async (db, table, who, column, value) =>
  (await db(`SELECT status FROM ${table} WHERE cardno = ? AND ${column} = ?`, [who.cardno, value])).map((r) => r.status);

journey('An Adhyayan with a stay, meals and a ride: the price shown is the price charged, and one payment confirms it', async ({ world, day, member, pay, db, sent }) => {
  const { asha } = world.people;
  const event = world.events.adhyayan;
  const body = booking(asha, adhyayan(event, asha), stay(day, asha, event.from, event.to), meals(day, asha, event.from, event.to), trip(day, asha, event.from, DADAR, RC));
  const before = await everything(db);

  const preview = await member('POST', '/mumukshu/validate', { ...body, per_person: true });
  assert.equal(preview.status, 200, JSON.stringify(preview.body));
  assert.equal(preview.body.data.totalCharge, 1900);
  assert.deepEqual(added(before, await everything(db)), {}, 'looking at the price books nothing');

  const res = await member('POST', '/mumukshu/booking', body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.order.amount, 190000);
  assert.deepEqual(added(before, await everything(db)), { room_booking: 1, food_db: 3, travel_db: 1, shibir_booking_db: 1, transactions: 2 });

  await pay(res.body.order);
  assert.deepEqual(await statuses(db, 'room_booking', asha, 'checkin', day(event.from)), ['pending checkin']);
  assert.deepEqual(await statuses(db, 'shibir_booking_db', asha, 'shibir_id', event.id), ['confirmed']);
  assert.deepEqual(await statuses(db, 'travel_db', asha, 'date', day(event.from)), ['awaiting confirmation'], 'the ride still waits for staff');
  const s = await sent((s) => told(s, asha, event.name) && mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed'));
  assert.ok(told(s, asha, event.name));
  assert.ok(mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed' && m.body.includes(event.name)));
});

journey('When the ride is refused, the Adhyayan, stay and meals are not booked either', async ({ world, day, member, db, sent }) => {
  const { asha } = world.people;
  const event = world.events.adhyayan;
  assert.equal((await member('POST', '/mumukshu/booking', booking(asha, trip(day, asha, event.from, DADAR, RC)))).status, 200);
  await sent((s) => mailTo(s, emailOf(world, asha)).length);
  const before = await everything(db);
  const seats = await seatsLeft(db, 'shibir_db', event);
  const mails = async () => mailTo(await sent(), emailOf(world, asha)).length;
  const told_before = await mails();

  const res = await member('POST', '/mumukshu/booking', booking(asha,
    adhyayan(event, asha), stay(day, asha, event.from, event.to), meals(day, asha, event.from, event.to), trip(day, asha, event.from, DADAR, RC)));
  assert.equal(res.status, 400, JSON.stringify(res.body));
  assert.deepEqual(added(before, await everything(db)), {});
  assert.equal(await seatsLeft(db, 'shibir_db', event), seats);
  assert.equal(await mails(), told_before, 'no message about a booking that did not happen');
});

journey('An Utsav with a ride and meals the day before; a second package is refused with nothing added', async ({ world, day, member, pay, db }) => {
  const { asha } = world.people;
  const event = world.events.utsav;
  const { utsavWhole, utsavShort } = world.packages;
  const book = (pack) => member('POST', '/mumukshu/booking', booking(asha, utsav(event, pack, asha), trip(day, asha, event.from - 1, DADAR, RC)));
  const res = await book(utsavWhole);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.order.amount, 400000);
  await pay(res.body.order);
  assert.deepEqual(await statuses(db, 'utsav_booking', asha, 'utsavid', event.id), ['confirmed']);
  assert.deepEqual(await statuses(db, 'travel_db', asha, 'date', day(event.from - 1)), ['awaiting confirmation']);

  const before = await everything(db);
  const seats = await seatsLeft(db, 'utsav_db', event);
  assert.equal((await book(utsavShort)).status, 400);
  assert.deepEqual(added(before, await everything(db)), {});
  assert.equal(await seatsLeft(db, 'utsav_db', event), seats);
});

journey('A member books an Adhyayan with stay and meals for their guest and pays for it', async ({ world, day, member, pay, db }) => {
  const { asha, tara } = world.people;
  const event = world.events.adhyayan;
  const body = {
    cardno: asha.cardno,
    primary_booking: { booking_type: 'adhyayan', details: { shibir_ids: [event.id], guests: [tara.cardno] } },
    addons: [
      { booking_type: 'room', details: { checkin_date: day(event.from), checkout_date: day(event.to), guestGroup: [{ guests: [tara.cardno], roomType: 'nac' }] } },
      { booking_type: 'food', details: { start_date: day(event.from), end_date: day(event.to), guestGroup: [{ guests: [tara.cardno], meals: ['breakfast', 'lunch', 'dinner'], spicy: 1, high_tea: 'TEA' }] } }
    ]
  };
  const res = await member('POST', '/guest/booking', body);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const order = res.body.data || res.body.order;
  const rows = await db('SELECT cardno, category, status FROM transactions WHERE createdAt >= (SELECT MIN(createdAt) FROM shibir_booking_db WHERE cardno = ?) AND cardno IN (?)', [tara.cardno, [asha.cardno, tara.cardno]]);
  assert.ok(rows.length >= 2 && rows.every((r) => r.cardno === asha.cardno), `the host is charged: ${JSON.stringify(rows)}`);
  await pay(order);
  for (const table of ['room_booking', 'shibir_booking_db']) {
    const [row] = await db(`SELECT status, bookedBy FROM ${table} WHERE cardno = ? ORDER BY createdAt DESC`, [tara.cardno]);
    assert.equal(row.bookedBy, asha.cardno, table);
    assert.ok(['confirmed', 'pending checkin'].includes(row.status), `${table}: ${row.status}`);
  }
  assert.equal((await db('SELECT COUNT(*) n FROM food_db WHERE cardno = ? AND date >= ?', [tara.cardno, day(event.from)]))[0].n, 3);
});

journey('A stay with the Adhyayan inside it as an extra; a full Adhyayan only makes that part wait', async ({ world, day, member, pay, db }) => {
  const { asha } = world.people;
  const event = world.events.adhyayanFull;
  const res = await member('POST', '/mumukshu/booking', booking(asha, stay(day, asha, event.from, event.to), adhyayan(event, asha)));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.order.amount, 140000, 'the waiting seat is not charged');
  assert.deepEqual(res.body.waitingBookingCountMap.adhyayan?.waiting, 1);
  await pay(res.body.order);
  assert.deepEqual(await statuses(db, 'room_booking', asha, 'checkin', day(event.from)), ['pending checkin']);
  assert.deepEqual(await statuses(db, 'shibir_booking_db', asha, 'shibir_id', event.id), ['waiting']);
});
