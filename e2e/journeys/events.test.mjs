// Adhyayan and Utsav: seats, the waiting list, money on cancel, meals that come with a package, and feedback.
import { assert, journey } from '../journey.mjs';
import { adhyayan, booking, dmy, emailOf, mailTo, told, utsav, whatsappTo } from './app.mjs';

const longDate = (date) => new Date(`${date}T00:00:00Z`).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });
const register = (member, who, part) => member('POST', '/mumukshu/booking', booking(who, part));
const seat = async (db, event, who) =>
  (await db('SELECT bookingid, status, bookedBy FROM shibir_booking_db WHERE cardno = ? AND shibir_id = ? ORDER BY createdAt DESC', [who.cardno, event.id]))[0];
const place = async (db, event, who) =>
  (await db('SELECT bookingid, status, packageid FROM utsav_booking WHERE cardno = ? AND utsavid = ? ORDER BY createdAt DESC', [who.cardno, event.id]))[0];
const left = async (db, table, event) => (await db(`SELECT available_seats n FROM ${table} WHERE id = ?`, [event.id]))[0].n;
const leave = (member, who, bookingid) => member('DELETE', '/adhyayan/cancel', { cardno: who.cardno, bookingid });
const withdraw = (member, who, bookingid) => member('DELETE', '/utsav/booking', { cardno: who.cardno, bookingid });
const credit = async (db, who, kind) => {
  const [{ credits }] = await db('SELECT credits FROM card_db WHERE cardno = ?', [who.cardno]);
  return ((typeof credits === 'string' ? JSON.parse(credits) : credits) || {})[kind] || 0;
};
const mealDays = async (db, who, from) =>
  (await db('SELECT date FROM food_db WHERE cardno = ? AND date >= ? AND (breakfast OR lunch OR dinner) ORDER BY date', [who.cardno, from])).map((m) => m.date);

journey('A free Adhyayan is confirmed at once, a paid one after payment', async ({ world, day, member, pay, db, sent }) => {
  const { asha } = world.people;
  const { adhyayanFree: free, adhyayan: paid } = world.events;
  const before = await left(db, 'shibir_db', free);
  const a = await register(member, asha, adhyayan(free, asha));
  assert.equal(a.body.order.amount, 0);
  assert.equal((await seat(db, free, asha)).status, 'confirmed');
  assert.equal(await left(db, 'shibir_db', free), before - 1);
  assert.equal((await register(member, asha, adhyayan(free, asha))).status, 400, 'not twice');
  assert.equal(await left(db, 'shibir_db', free), before - 1);

  const b = await register(member, asha, adhyayan(paid, asha));
  assert.equal(b.body.order.amount, 50000);
  assert.equal((await seat(db, paid, asha)).status, 'pending');
  await pay(b.body.order);
  assert.equal((await seat(db, paid, asha)).status, 'confirmed');
  const s = await sent((s) => mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed') && told(s, asha, free.name));
  assert.ok(told(s, asha, asha.name, free.name), 'the free seat is announced by name');
  assert.ok(mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed' && m.body.includes(paid.name)));
});

journey('A full Adhyayan makes people wait, and a cancel moves the first in line up', async ({ world, member, later, db, sent }) => {
  const { asha, jinal, dev } = world.people;
  const event = world.events.adhyayan;
  await db('UPDATE shibir_db SET available_seats = 1 WHERE id = ?', [event.id]);
  await register(member, dev, adhyayan(event, dev));
  const first = await register(member, asha, adhyayan(event, asha));
  assert.deepEqual(first.body.waitingBookingCountMap.adhyayan, { waiting: 1, total: 1 });
  assert.equal(first.body.order.amount, 0, 'waiting costs nothing');
  await later({ hours: 1 });
  await register(member, jinal, adhyayan(event, jinal));
  assert.equal((await seat(db, event, asha)).status, 'waiting');
  await db("UPDATE card_db SET token = 'ExponentPushToken[asha]' WHERE cardno = ?", [asha.cardno]);

  const devSeat = await seat(db, event, dev);
  assert.equal((await leave(member, asha, devSeat.bookingid)).status, 404, 'she cannot cancel his seat');
  assert.equal((await leave(member, dev, devSeat.bookingid)).status, 200);
  assert.deepEqual([(await seat(db, event, asha)).status, (await seat(db, event, jinal)).status], ['pending', 'waiting']);
  assert.equal(await left(db, 'shibir_db', event), 0);
  const s = await sent((s) => s.push.some((p) => p.to === 'ExponentPushToken[asha]') && mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Raj Adhyayan Booking Updated'));
  assert.ok(s.push.some((p) => p.to === 'ExponentPushToken[asha]' && /24 hours/.test(p.body)), 'push asks her to pay in 24 hours');
  assert.ok(mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Raj Adhyayan Booking Updated' && m.body.includes(event.name)));
  assert.ok(told(s, asha, event.name, 'pending'));
  assert.equal((await leave(member, dev, devSeat.bookingid)).status, 400, 'a double tap frees no second seat');
  assert.equal((await seat(db, event, jinal)).status, 'waiting');
});

journey('Many people at once: seats never go below zero and nobody gets a seat that is not there', async ({ world, member, db }) => {
  const event = world.events.adhyayan;
  const { asha, dev, leela, kishor, pooja, payal, sam, raj } = world.people;
  const crowd = [asha, dev, leela, kishor, pooja, payal, sam, raj];
  await db('UPDATE shibir_db SET available_seats = 2 WHERE id = ?', [event.id]);
  const answers = await Promise.all(crowd.map((who) => register(member, who, adhyayan(event, who))));
  assert.deepEqual(answers.map((a) => a.status), Array(8).fill(200));
  const statuses = (await db('SELECT status FROM shibir_booking_db WHERE shibir_id = ? AND cardno IN (?)', [event.id, crowd.map((c) => c.cardno)])).map((r) => r.status);
  assert.equal(statuses.filter((s) => s !== 'waiting').length, 2);
  assert.equal(statuses.filter((s) => s === 'waiting').length, 6);
  assert.equal(await left(db, 'shibir_db', event), 0);
});

journey('An unpaid seat is freed after 24 hours and goes to the person waiting', async ({ world, member, later, sweep, db, sent }) => {
  const { asha, dev, jinal, bhavin } = world.people;
  const event = world.events.adhyayan;
  // Bhavin already holds an unpaid seat; Dev takes the only other one, so two people have to wait.
  await db('UPDATE shibir_db SET available_seats = 1 WHERE id = ?', [event.id]);
  await register(member, dev, adhyayan(event, dev));
  await register(member, asha, adhyayan(event, asha));
  await register(member, jinal, adhyayan(event, jinal));
  await later({ hours: 25 });
  await sweep();
  const now = async () => Promise.all([bhavin, dev, asha, jinal].map(async (who) => (await seat(db, event, who)).status));
  assert.deepEqual(await now(), ['admin cancelled', 'admin cancelled', 'pending', 'pending']);
  assert.equal(await left(db, 'shibir_db', event), 0);
  const s = await sent((s) => mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Raj Adhyayan Booking Updated'));
  assert.ok(mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Raj Adhyayan Booking Updated'));
  assert.ok(mailTo(s, emailOf(world, dev)).some((m) => /cancel/i.test(m.subject)));
  await sweep();
  assert.deepEqual(await now(), ['admin cancelled', 'admin cancelled', 'pending', 'pending'], 'their own 24 hours start at the move');
});

journey('Cancelling a paid Adhyayan gives nothing back; a staff cancel gives the full fee as credit for next time', async ({ world, member, staff, pay, db }) => {
  const { asha } = world.people;
  const { adhyayan: event, adhyayanKolkata: other } = world.events;
  const paidSeat = async (e) => {
    await pay((await register(member, asha, adhyayan(e, asha))).body.order);
    return (await seat(db, e, asha)).bookingid;
  };
  await leave(member, asha, await paidSeat(event));
  assert.equal(await credit(db, asha, 'adhyayan'), 0);
  const bookingid = await paidSeat(other);
  const res = await staff('adhyayanAdmin')('PUT', '/admin/adhyayan/status', { shibir_id: other.id, bookingid, status: 'admin cancelled', description: 'called off' });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await credit(db, asha, 'adhyayan'), 300);
  const again = await register(member, asha, adhyayan(world.events.adhyayanDhule, asha));
  assert.equal(again.body.order.amount, 0);
  assert.equal((await seat(db, world.events.adhyayanDhule, asha)).status, 'confirmed');
});

journey('An Adhyayan in another town is charged, dated and needs no stay', async ({ world, day, member, db, sent }) => {
  const { asha } = world.people;
  const event = world.events.adhyayanKolkata;
  const res = await register(member, asha, adhyayan(event, asha));
  assert.equal(res.body.order.amount, 30000);
  const s = await sent((s) => whatsappTo(s, asha).length);
  assert.ok(told(s, asha, event.name, dmy(day(event.from))) || told(s, asha, event.name, longDate(day(event.from))), JSON.stringify(whatsappTo(s, asha)));
  assert.equal((await db('SELECT bookingid FROM room_booking WHERE cardno = ? AND checkin >= ?', [asha.cardno, day(0)])).length, 0);
});

journey('The message for an Adhyayan in another town gives that town as the venue', async ({ world, member, sent }) => {
  const { asha } = world.people;
  await register(member, asha, adhyayan(world.events.adhyayanKolkata, asha));
  const s = await sent((s) => whatsappTo(s, asha).length);
  const words = whatsappTo(s, asha).flatMap((m) => m.text);
  assert.ok(words.includes('Kolkata') && !words.includes('Research Centre'), JSON.stringify(words));
}, { known: 'the WhatsApp for an Adhyayan held in another town says the venue is the Research Centre' });

journey('Adhyayan feedback is taken only from someone who attended, and only once', async ({ world, member }) => {
  const { sonal, asha, jinal } = world.people;
  const { adhyayanPast: past, adhyayan: future, adhyayanFull } = world.events;
  const answers = {
    swadhay_karta_rating: 5, personal_interaction_rating: 4, swadhay_karta_suggestions: 'none', raj_adhyayan_interest: true,
    loved_most: 'all', improvement_suggestions: 'none', food_rating: 5, stay_rating: 4
  };
  const give = (who, e) => member('POST', '/adhyayan/feedback', { cardno: who.cardno, shibir_id: e.id, ...answers });
  const may = (who, e) => member('GET', `/adhyayan/feedback/validate?shibir_id=${e.id}&cardno=${who.cardno}`);
  assert.equal((await may(asha, past)).status, 403, 'she did not attend');
  assert.equal((await give(asha, past)).status, 403);
  assert.equal((await may(jinal, adhyayanFull)).status, 400, 'it has not started');
  assert.equal((await give(asha, future)).status, 400);
  assert.equal((await may(sonal, past)).status, 200);
  assert.equal((await give(sonal, past)).status, 201);
  assert.ok((await give(sonal, past)).status >= 400, 'once only');
});

journey('An Utsav package books a place and its meals; cancelling removes both', async ({ world, day, member, pay, db, sent }) => {
  const { asha, dev } = world.people;
  const event = world.events.utsav;
  const { utsavWhole, utsavShort } = world.packages;
  const before = await left(db, 'utsav_db', event);
  const res = await register(member, asha, utsav(event, utsavShort, asha));
  assert.equal(res.body.order.amount, 180000);
  assert.deepEqual(await mealDays(db, asha, day(event.from - 3)), [day(event.from + 3), day(event.from + 4)]);
  assert.equal(await left(db, 'utsav_db', event), before - 1);
  assert.equal((await register(member, asha, utsav(event, utsavWhole, asha))).status, 400, 'one package per Utsav');
  await pay(res.body.order);
  const mine = await place(db, event, asha);
  assert.equal(mine.status, 'confirmed');
  let s = await sent((s) => whatsappTo(s, asha).some((m) => m.text.includes('confirmed')) || whatsappTo(s, asha).length > 1);
  assert.ok(told(s, asha, event.name, utsavShort.name));

  assert.equal((await withdraw(member, dev, mine.bookingid)).status, 404, 'not someone else’s');
  assert.equal((await withdraw(member, asha, mine.bookingid)).status, 200);
  assert.deepEqual(await mealDays(db, asha, day(event.from - 3)), []);
  assert.equal(await left(db, 'utsav_db', event), before);
  assert.equal(await credit(db, asha, 'utsav'), 0, 'no money back when the member cancels');
  assert.equal((await withdraw(member, asha, mine.bookingid)).status, 400, 'a double tap frees no second seat');
  assert.equal(await left(db, 'utsav_db', event), before);
});

journey('A full Utsav makes people wait without meals or charge, and staff move them up', async ({ world, day, member, staff, db }) => {
  const { asha } = world.people;
  const event = world.events.utsavFull;
  const pack = world.packages.utsavFull;
  const res = await register(member, asha, utsav(event, pack, asha));
  assert.equal(res.body.order.amount, 0);
  const mine = await place(db, event, asha);
  assert.equal(mine.status, 'waiting');
  assert.deepEqual(await mealDays(db, asha, day(event.from)), []);

  const desk = staff('utsavAdmin');
  const move = () => desk('PUT', '/admin/utsav/status', { utsav_id: event.id, bookingid: mine.bookingid, status: 'pending', description: '' });
  assert.ok((await move()).status >= 400, 'there is still no seat');
  await db('UPDATE utsav_db SET available_seats = 1 WHERE id = ?', [event.id]);
  const moved = await move();
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal((await place(db, event, asha)).status, 'pending');
  assert.equal(await left(db, 'utsav_db', event), 0);
  assert.equal((await mealDays(db, asha, day(event.from))).length, 3);
});

journey('Many people at once for the last Utsav places', async ({ world, member, db }) => {
  const event = world.events.utsav;
  const { asha, dev, kishor, pooja, payal, raj } = world.people;
  const crowd = [asha, dev, kishor, pooja, payal, raj];
  await db('UPDATE utsav_db SET available_seats = 2 WHERE id = ?', [event.id]);
  const answers = await Promise.all(crowd.map((who) => register(member, who, utsav(event, world.packages.utsavWhole, who))));
  assert.deepEqual(answers.map((a) => a.status), Array(6).fill(200));
  const got = (await db('SELECT status FROM utsav_booking WHERE utsavid = ? AND cardno IN (?)', [event.id, crowd.map((c) => c.cardno)])).map((r) => r.status);
  assert.equal(got.filter((s) => s !== 'waiting').length, 2);
  assert.equal(await left(db, 'utsav_db', event), 0);
});

journey('Utsav feedback is for those who were there, and only for a few days', async ({ world, day, member, db }) => {
  const { sonal, asha, hetal } = world.people;
  const { utsavPast: past, utsav: future } = world.events;
  const answers = [
    ['event_rating', 'rating', 5], ['stay_rating', 'rating', 4], ['food_rating', 'rating', 5],
    ['program_rating', 'rating', 5], ['loved_most', 'text', 'all'], ['improvement_suggestions', 'text', 'none']
  ].map(([question_id, question_type, answer]) => ({ question_id, question_text: question_id, question_type, answer }));
  const give = (who, e, body = answers) => member('POST', '/utsav/feedback', { cardno: who.cardno, utsav_id: e.id, answers: body });
  assert.ok((await give(asha, past)).status >= 400, 'she was not there');
  assert.ok((await give(hetal, future)).status >= 400, 'not before it starts');
  assert.ok((await give(sonal, past)).status >= 400, 'nine days after it started is too late');
  await db('UPDATE utsav_db SET start_date = ?, end_date = ? WHERE id = ?', [day(-5), day(-2), past.id]);
  assert.ok((await give(sonal, past, answers.filter((a) => a.question_id !== 'food_rating'))).status >= 400, 'every rating is needed');
  const res = await give(sonal, past);
  assert.ok(res.status < 300, JSON.stringify(res.body));
  assert.ok((await give(sonal, past)).status >= 400, 'once only');
});

journey('A member can write a long note with an Utsav booking', async ({ world, member, db }) => {
  const { asha } = world.people;
  const event = world.events.utsav;
  const request = utsav(event, world.packages.utsavWhole, asha);
  request.details.mumukshus[0].other = 'My mother is 82, so please give us beds on the ground floor. '.repeat(6);
  const res = await register(member, asha, request);
  assert.equal(res.status, 200, res.body?.message);
  assert.ok(await place(db, event, asha), 'the booking was made');
}, { known: 'the live database keeps 255 letters of the note, and a longer one makes the whole booking fail' });
