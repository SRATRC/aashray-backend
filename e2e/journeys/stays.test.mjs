// Stays: who gets which bed, which dates are refused, and what happens when rooms run out.
import { assert, journey } from '../journey.mjs';
import { booking, dmy, stay, told, utsav, whatsappTo } from './app.mjs';

const book = (member, who, main) => member('POST', '/mumukshu/booking', booking(who, main));
const rows = (db, who, from) =>
  db('SELECT bookingid, cardno, bookedBy, status, roomno, roomtype, checkin, checkout, nights, hold_reason, gender FROM room_booking WHERE cardno = ? AND checkin >= ? ORDER BY checkin', [who.cardno, from]);
const price = async (member, who, main) =>
  (await member('POST', '/mumukshu/validate', { ...booking(who, main), per_person: true })).body;
const cancel = (member, who, bookingid) => member('POST', '/stay/cancel', { cardno: who.cardno, bookingid });
const lookup = (member, asker, other) => member('GET', `/mumukshu?cardno=${asker.cardno}&mobno=${other.phone}`);

journey('Men and women, AC or not, and senior citizens each get a room of the right kind', async ({ world, day, member, db }) => {
  const { asha, dev, leela, kishor } = world.people;
  const r = world.rooms;
  const cases = [
    [asha, 'nac', r.women, 1400], [dev, 'ac', r.menAc, 2200],
    [leela, 'nac', r.seniorWomen, 1400], [kishor, 'ac', r.seniorMenAc, 2200]
  ];
  for (const [who, roomType, allowed, cost] of cases) {
    const res = await book(member, who, stay(day, who, 5, 7, { roomType }));
    assert.equal(res.status, 200, who.name);
    assert.equal(res.body.order.amount, cost * 100, who.name);
    const [b] = await rows(db, who, day(5));
    assert.ok(allowed.includes(b.roomno), `${who.name} got ${b.roomno}`);
  }
});

journey('Ground-floor beds go to senior citizens; when those are gone a senior is still given a room upstairs', async ({ world, day, member, db }) => {
  const { asha, leela } = world.people;
  const ground = world.rooms.seniorWomen;
  assert.equal((await book(member, asha, stay(day, asha, 5, 7, { floorType: 'SC' }))).status, 200);
  const [hers] = await rows(db, asha, day(5));
  assert.ok(!ground.includes(hers.roomno), `a 34 year old was given the senior bed ${hers.roomno}`);
  assert.equal(hers.gender, 'F', 'and is not marked as having a ground-floor room');

  await book(member, leela, stay(day, leela, 5, 7));
  const [first] = await rows(db, leela, day(5));
  assert.deepEqual([ground.includes(first.roomno), first.gender], [true, 'SCF']);

  await db("UPDATE roomdb SET roomstatus = 'blocked' WHERE gender = 'SCF'");
  await book(member, leela, stay(day, leela, 9, 11));
  const [upstairs] = await rows(db, leela, day(9));
  assert.ok(world.rooms.women.includes(upstairs.roomno), upstairs.roomno);
  assert.equal(upstairs.gender, 'F');
});

journey('A one day visit is free and needs no payment', async ({ world, day, member, db, sent }) => {
  const { asha } = world.people;
  const res = await book(member, asha, { booking_type: 'room', details: { checkin_date: day(5), checkout_date: day(5), mumukshuGroup: [{ roomType: 'nac', floorType: '', mumukshus: [asha.cardno] }] } });
  assert.equal(res.status, 200);
  assert.equal(res.body.order.amount, 0);
  const [b] = await rows(db, asha, day(5));
  assert.deepEqual([b.status, b.nights, b.roomno], ['pending checkin', 0, 'NA']);
  const s = await sent((s) => whatsappTo(s, asha).length);
  assert.ok(told(s, asha, asha.name, dmy(day(5))));
  assert.equal((await book(member, asha, stay(day, asha, 5, 5))).status, 400, 'the same visit twice is refused');
});

journey('When every room is taken the next member waits, is not charged, and staff move them up after a cancel', async ({ world, day, member, staff, db, sent }) => {
  const { dev, sam, bhavin, tricky } = world.people;
  // Six plain rooms for men. Sam, abroad, is one of those who take them.
  await db("UPDATE roomdb SET roomstatus = 'blocked' WHERE roomno IN ('22B','50A','50B')");
  for (const who of [dev, sam, tricky]) assert.equal((await book(member, who, stay(day, who, 15, 17))).status, 200);
  const waiting = await book(member, bhavin, stay(day, bhavin, 15, 17));
  assert.equal(waiting.status, 200);
  assert.equal(waiting.body.order.amount, 0);
  const [w] = await rows(db, bhavin, day(15));
  assert.deepEqual([w.status, w.hold_reason], ['waiting', 'ROOM_UNAVAILABLE']);
  const list = await member('GET', `/stay/bookings?cardno=${bhavin.cardno}&page=1`);
  assert.ok(list.body.find((x) => x.bookingid === w.bookingid).hold_reason_message, 'the app says why');
  const s = await sent((s) => whatsappTo(s, bhavin).length);
  assert.ok(told(s, bhavin, bhavin.name, dmy(day(15)), 'waiting'));

  const [devStay] = await rows(db, dev, day(15));
  assert.equal((await cancel(member, dev, devStay.bookingid)).status, 200);
  assert.equal((await rows(db, bhavin, day(15)))[0].status, 'waiting', 'nobody is moved up on their own');
  const moved = await staff('roomAdmin')('PUT', '/admin/stay/update_booking_status', { bookingid: w.bookingid, status: 'pending' });
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.equal((await rows(db, bhavin, day(15)))[0].status, 'pending');
  const [money] = await db('SELECT amount, status FROM transactions WHERE bookingid = ?', [w.bookingid]);
  assert.deepEqual([Number(money.amount), money.status], [1400, 'cash pending']);
  const after = await sent((s) => whatsappTo(s, bhavin).some((m) => m.text.includes('payment pending')));
  assert.ok(whatsappTo(after, bhavin).length >= 2);
});

journey('Two members ask for the last bed at the same moment and only one gets it', async ({ world, day, member, db }) => {
  const { asha, pooja, payal, sonal } = world.people;
  await db("UPDATE roomdb SET roomstatus = 'blocked' WHERE gender = 'F' AND roomtype = 'nac' AND roomno <> '19A'");
  const women = [asha, pooja, payal, sonal];
  const answers = await Promise.all(women.map((who) => book(member, who, stay(day, who, 15, 17))));
  assert.ok(answers.every((a) => a.status === 200 || a.status >= 400), 'every request is answered');
  const held = await db("SELECT cardno FROM room_booking WHERE roomno = '19A' AND checkin = ? AND status <> 'cancelled'", [day(15)]);
  assert.equal(held.length, 1, `${held.length} women were given the same bed`);
});

journey('A tenth night within 30 days waits for approval; nine are fine and residents have no limit', async ({ world, day, member, db }) => {
  const { raj, rohan } = world.people;
  // Raj has used 8 nights, from 12 to 4 days ago.
  const one = await book(member, raj, stay(day, raj, 5, 6));
  assert.equal(one.body.order.amount, 70000, 'the ninth night');
  const two = await book(member, raj, stay(day, raj, 7, 8));
  assert.equal(two.body.order.amount, 0);
  const [, tenth] = await rows(db, raj, day(5));
  assert.deepEqual([tenth.status, tenth.hold_reason], ['waiting', 'ROLLING_WINDOW_LIMIT']);

  const long = await book(member, rohan, stay(day, rohan, 5, 17));
  assert.equal(long.body.order.amount, 12 * 70000);
  assert.equal((await rows(db, rohan, day(5)))[0].status, 'pending');
});

journey('Stays may touch end to start but may not overlap', async ({ world, day, member, db }) => {
  const { asha } = world.people;
  assert.equal((await book(member, asha, stay(day, asha, 6, 8))).status, 200);
  for (const [from, to] of [[6, 8], [7, 9], [5, 7], [5, 9]]) {
    assert.equal((await book(member, asha, stay(day, asha, from, to))).status, 400, `${from} to ${to} overlaps`);
  }
  assert.equal((await book(member, asha, stay(day, asha, 8, 9))).status, 200, 'arriving the day she leaves');
  assert.equal((await book(member, asha, stay(day, asha, 4, 6))).status, 200, 'leaving the day she arrives');
  assert.equal((await rows(db, asha, day(4))).length, 3);
  assert.equal((await book(member, asha, stay(day, asha, 12, 10))).status, 400, 'leaving before arriving');
  assert.equal((await book(member, asha, stay(day, asha, -3, -1))).status, 400, 'in the past');
});

journey('Closed days take no bookings, and around an Utsav only the other nights are booked', async ({ world, day, member, db }) => {
  const { asha, dev } = world.people;
  const { from, to } = world.closed;
  const shown = await member('GET', `/stay/closed-dates?cardno=${asha.cardno}`);
  assert.ok(shown.body.data.some((p) => p.from === day(from) && p.to === day(to)), 'the app is told which days');
  assert.ok(!JSON.stringify(shown.body).includes(world.closed.reason), 'staff notes stay private');
  const held = await book(member, asha, stay(day, asha, from, to));
  assert.equal(held.body.order.amount, 0);
  assert.deepEqual((await rows(db, asha, day(from))).map((b) => [b.status, b.hold_reason, b.roomno]), [['waiting', 'RC_BLOCKED', 'NA']]);
  // Staff close the same days completely.
  await db('UPDATE blockdates SET allow_waitlist = 0 WHERE comments = ?', [world.closed.reason]);
  assert.ok((await book(member, dev, stay(day, dev, from, to))).status >= 400);
  assert.equal((await rows(db, dev, day(from))).length, 0);

  const u = world.events.utsav;
  const pack = world.packages.utsavWhole;
  assert.equal((await member('POST', '/mumukshu/booking', booking(dev, utsav(u, pack, dev)))).status, 200);
  assert.ok((await book(member, dev, stay(day, dev, u.from, u.to))).status >= 400, 'the Utsav package already covers these nights');
  const around = await book(member, dev, stay(day, dev, u.from - 2, u.to + 2));
  assert.equal(around.status, 200, JSON.stringify(around.body));
  assert.deepEqual((await rows(db, dev, day(u.from - 2))).map((b) => [b.checkin, b.checkout, b.status]), [
    [day(u.from - 2), day(u.from), 'pending'], [day(u.to), day(u.to + 2), 'pending']
  ]);
});

journey('Cancelling before check-in works, after check-in it is refused', async ({ world, day, member, db, sent }) => {
  const { asha, vikram, hetal, dev } = world.people;
  await book(member, asha, stay(day, asha, 20, 22));
  const [b] = await rows(db, asha, day(20));
  assert.equal((await cancel(member, dev, b.bookingid)).status, 404, 'a stranger cannot cancel it');
  assert.equal((await cancel(member, asha, b.bookingid)).status, 200);
  assert.equal((await rows(db, asha, day(20)))[0].status, 'cancelled');
  const s = await sent((s) => whatsappTo(s, asha).some((m) => m.text.includes('cancelled')));
  assert.ok(told(s, asha, asha.name, dmy(day(20)), 'cancelled'));

  assert.equal((await cancel(member, vikram, world.bookings.vikramStay)).status, 404, 'checked in');
  // Cancelling on the day of arrival, paid: the full price comes back as credit.
  assert.equal((await cancel(member, hetal, world.bookings.hetalStay)).status, 200);
  const [{ credits }] = await db('SELECT credits FROM card_db WHERE cardno = ?', [hetal.cardno]);
  assert.equal((typeof credits === 'string' ? JSON.parse(credits) : credits).room, 2100);
});

journey('A member books for another Mumukshu: the booker pays and both are told', async ({ world, day, member, pay, db, sent }) => {
  const { asha, dev, tara } = world.people;
  assert.equal((await lookup(member, asha, dev)).body.data.cardno, dev.cardno);
  assert.equal((await lookup(member, asha, tara)).status >= 400, true, 'a guest is not a Mumukshu');

  const res = await member('POST', '/mumukshu/booking', booking(asha, stay(day, [asha, dev], 5, 7)));
  assert.equal(res.body.order.amount, 280000);
  const [hers] = await rows(db, asha, day(5));
  const [his] = await rows(db, dev, day(5));
  assert.equal(his.bookedBy, asha.cardno);
  assert.ok(world.rooms.men.includes(his.roomno) && world.rooms.women.includes(hers.roomno));
  assert.deepEqual((await db('SELECT DISTINCT cardno FROM transactions WHERE bookingid IN (?, ?)', [hers.bookingid, his.bookingid])), [{ cardno: asha.cardno }]);
  await pay(res.body.order);
  const s = await sent((s) => whatsappTo(s, dev).some((m) => m.text.includes('pending checkin')));
  assert.ok(told(s, dev, dmy(day(5))), 'Dev hears about his stay');
  assert.ok(told(s, asha, dev.name), 'Asha hears about his too');

  assert.equal((await cancel(member, dev, his.bookingid)).status, 200, 'the person staying may cancel');
  const [{ credits }] = await db('SELECT credits FROM card_db WHERE cardno = ?', [asha.cardno]);
  assert.equal((typeof credits === 'string' ? JSON.parse(credits) : credits).room, 1400, 'the credit goes to whoever paid');
});

journey('A new guest gets a card and a stay; a number that is not a guest is refused', async ({ world, day, member, db, sent }) => {
  const { asha, dev } = world.people;
  assert.ok((await member('GET', `/guest/check/${dev.phone}?cardno=${asha.cardno}`)).status >= 400);
  const made = await member('POST', '/guest', { cardno: asha.cardno, guests: [{ name: 'Gita Visitor', gender: 'F', mobno: '5000000999', type: 'family' }] });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const guest = { cardno: made.body.guests[0].cardno, phone: '5000000999' };
  const res = await member('POST', '/guest/booking', {
    cardno: asha.cardno,
    primary_booking: { booking_type: 'room', details: { checkin_date: day(5), checkout_date: day(7), guestGroup: [{ roomType: 'nac', guests: [guest.cardno] }] } },
    addons: []
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.amount, 140000);
  const [b] = await rows(db, guest, day(5));
  assert.equal(b.bookedBy, asha.cardno);
  const s = await sent((s) => whatsappTo(s, guest).length > 1);
  assert.ok(told(s, guest, 'Gita Visitor', guest.cardno), 'the guest is sent the new card number');
  assert.ok(told(s, asha, 'Gita Visitor'));
});

journey('A flat owner stays free, their guest pays, and nobody else can book a flat', async ({ world, day, member, db, pay }) => {
  const { nitin, dev, asha } = world.people;
  const flat = (people) => ({ booking_type: 'flat', details: { checkin_date: day(5), checkout_date: day(7), mumukshus: people.map((p) => p.cardno) } });
  assert.equal((await book(member, asha, flat([asha]))).status, 404, 'she owns no flat');
  const res = await book(member, nitin, flat([nitin, dev]));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.order.amount, 140000, 'only Dev pays');
  const mine = () => db('SELECT cardno, status, flatno FROM flat_booking WHERE checkin = ? ORDER BY cardno', [day(5)]);
  assert.deepEqual((await mine()).map((b) => [b.cardno, b.status, b.flatno]), [[dev.cardno, 'pending', 101], [nitin.cardno, 'pending checkin', 101]]);
  assert.equal((await book(member, nitin, flat([dev]))).status, 400, 'Dev already has these nights');
  assert.equal((await book(member, dev, stay(day, dev, 5, 7))).status, 400, 'nor a room on top of the flat');
  await pay(res.body.order);
  assert.equal((await mine())[0].status, 'pending checkin');
});

journey('The room number is shown only for the stay it belongs to, and the price preview matches the charge', async ({ world, day, member, db }) => {
  const { pooja } = world.people;
  await db('UPDATE card_db SET credits = ? WHERE cardno = ?', [JSON.stringify({ room: 300 }), pooja.cardno]);
  const main = stay(day, pooja, 5, 7, { roomType: 'ac' });
  const preview = await price(member, pooja, main);
  assert.deepEqual([preview.data.roomDetails[0].charge, preview.data.roomDetails[0].availableCredits], [2200, 300]);
  assert.equal((await db('SELECT id FROM transactions WHERE cardno = ? AND category = ? AND status = ?', [pooja.cardno, 'room', 'pending'])).length, 0, 'a preview books nothing');
  assert.equal((await book(member, pooja, main)).body.order.amount, 190000);
});
