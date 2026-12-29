// Travel: a member asks, staff decide the fare, the member pays, and cancels follow the no-refund rule.
import { assert, journey } from '../journey.mjs';
import { RC, booking, dmy, emailOf, mailTo, told, trip, whatsappTo } from './app.mjs';

const DADAR = 'Dadar (Swaminarayan Temple)';
const ask = (member, who, part) => member('POST', '/mumukshu/booking', booking(who, part));
const trips = (db, who, from) =>
  db('SELECT bookingid, date, pickup_point, drop_point, status, type, total_people, bookedBy FROM travel_db WHERE cardno = ? AND date >= ? ORDER BY date, createdAt', [who.cardno, from]);
const myList = async (member, who) => (await member('GET', `/travel/booking?cardno=${who.cardno}&page=1`)).body.data;
const cancel = (member, who, bookingid) => member('DELETE', '/travel/booking', { cardno: who.cardno, bookingid });
const decide = (staff, bookingid, status, more = {}) =>
  staff('travelAdmin')('POST', '/admin/travel/booking/status', { bookingid, status, adminComments: '', ...more });
const travelCredit = async (db, who) => {
  const [{ credits }] = await db('SELECT credits FROM card_db WHERE cardno = ?', [who.cardno]);
  return ((typeof credits === 'string' ? JSON.parse(credits) : credits) || {}).travel || 0;
};

journey('One way: asked, given a fare, paid, confirmed, and cancelling returns no money', async ({ world, day, member, staff, pay, db, sent }) => {
  const { asha } = world.people;
  const res = await ask(member, asha, trip(day, asha, 5, 'Amar Mahal', RC));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.order.amount, 0, 'no fare until staff set one');
  const [{ bookingid, status }] = await trips(db, asha, day(5));
  assert.equal(status, 'awaiting confirmation');
  let s = await sent((s) => whatsappTo(s, asha).length);
  assert.ok(told(s, asha, asha.name, 'Amar Mahal', RC, dmy(day(5))));

  assert.equal((await decide(staff, bookingid, 'proceed for payment', { charges: 700 })).status, 200);
  assert.deepEqual((await myList(member, asha)).filter((t) => t.bookingid === bookingid).map((t) => [t.status, Number(t.amount)]), [['proceed for payment', 700]]);
  const order = (await member('POST', '/razorpay/payv2', { cardno: asha.cardno, data: [{ bookingid, category: 'travel' }] })).body.data;
  assert.equal(order.amount, 70000);
  await pay(order);
  assert.equal((await trips(db, asha, day(5)))[0].status, 'confirmed');
  s = await sent((s) => whatsappTo(s, asha).some((m) => m.text.some((t) => /^pay_/.test(t))) && mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed'));
  assert.ok(whatsappTo(s, asha).some((m) => m.text.includes(dmy(day(5))) && m.text.some((t) => /^pay_/.test(t))), 'confirmed, with the payment reference');

  assert.equal((await cancel(member, asha, bookingid)).status, 200);
  assert.equal((await trips(db, asha, day(5)))[0].status, 'cancelled');
  assert.equal(await travelCredit(db, asha), 0);
  assert.equal((await cancel(member, asha, bookingid)).status, 404, 'not twice');
  assert.ok((await decide(staff, bookingid, 'confirmed')).status >= 400, 'staff cannot revive it');
});

journey('Both ways can be booked, one booking per direction a day, and one end must be the Research Centre', async ({ world, day, member, db }) => {
  const { asha } = world.people;
  assert.equal((await ask(member, asha, trip(day, asha, 5, 'Amar Mahal', RC))).status, 200);
  assert.equal((await ask(member, asha, trip(day, asha, 7, RC, 'Amar Mahal'))).status, 200);
  assert.equal((await ask(member, asha, trip(day, asha, 5, RC, 'Airoli'))).status, 200, 'back the same day');
  assert.equal((await ask(member, asha, trip(day, asha, 5, DADAR, RC))).status, 400, 'a second ride in the same direction');
  const elsewhere = await member('POST', '/mumukshu/validate', booking(asha, trip(day, asha, 9, DADAR, 'Airoli')));
  assert.equal(elsewhere.status, 400, 'neither end is the Research Centre');
  assert.equal((await ask(member, asha, trip(day, asha, -1, DADAR, RC))).status, 400, 'in the past');
  assert.deepEqual((await trips(db, asha, day(0))).map((t) => t.date), [day(5), day(5), day(7)]);
});

journey('A full car for a family: the booker is told and pays, and both see it', async ({ world, day, member, staff, db, sent }) => {
  const { asha, dev } = world.people;
  const res = await ask(member, asha, trip(day, dev, 5, DADAR, RC, { type: 'full', total_people: 4 }));
  assert.equal(res.status, 200);
  const [b] = await trips(db, dev, day(5));
  assert.deepEqual([b.type, b.total_people, b.bookedBy], ['full', 4, asha.cardno]);
  let s = await sent((s) => whatsappTo(s, asha).length && whatsappTo(s, dev).length);
  assert.ok(told(s, asha, dev.name, dmy(day(5))));
  assert.ok(told(s, dev, asha.name, dmy(day(5))));

  await decide(staff, b.bookingid, 'proceed for payment', { charges: 2500 });
  assert.deepEqual(await db('SELECT cardno, amount FROM transactions WHERE bookingid = ?', [b.bookingid]).then((r) => r.map((t) => [t.cardno, Number(t.amount)])), [[asha.cardno, 2500]]);
  assert.equal((await myList(member, asha)).some((t) => t.bookingid === b.bookingid), true);
  assert.equal((await myList(member, dev)).some((t) => t.bookingid === b.bookingid), true);
});

journey('When a confirmed rider cancels, the one waiting on that day and direction moves up and hears of it', async ({ world, day, member, db, sent }) => {
  const { hetal, jinal } = world.people;
  assert.equal((await cancel(member, hetal, world.bookings.hetalTravel)).status, 200);
  assert.equal((await trips(db, jinal, day(1)))[0].status, 'awaiting confirmation');
  assert.equal((await db('SELECT id FROM travel_bus_passengers WHERE bookingid = ?', [world.bookings.hetalTravel])).length, 0, 'off the bus');
  const s = await sent((s) => mailTo(s, emailOf(world, jinal)).length);
  assert.ok(mailTo(s, emailOf(world, jinal)).some((m) => /travel/i.test(m.subject)));
});

journey('Staff refusing a ride: with credit it comes back for next time, without credit it does not', async ({ world, day, member, staff, pay, db, sent }) => {
  const { asha } = world.people;
  const rideAndPay = async (n) => {
    await ask(member, asha, trip(day, asha, n, 'Amar Mahal', RC));
    const [{ bookingid }] = await trips(db, asha, day(n));
    await decide(staff, bookingid, 'proceed for payment', { charges: 700 });
    await pay((await member('POST', '/razorpay/payv2', { cardno: asha.cardno, data: [{ bookingid, category: 'travel' }] })).body.data);
    return bookingid;
  };
  const first = await rideAndPay(5);
  assert.equal((await decide(staff, first, 'admin cancelled', { issueCredits: 'no' })).status, 200);
  assert.equal(await travelCredit(db, asha), 0);
  const second = await rideAndPay(7);
  assert.equal((await decide(staff, second, 'admin cancelled', { issueCredits: 'yes' })).status, 200);
  assert.equal(await travelCredit(db, asha), 700);
  const s = await sent((s) => whatsappTo(s, asha).some((m) => m.text.includes('700')));
  assert.ok(whatsappTo(s, asha).some((m) => m.text.includes('700')), 'the message states the credit');

  await ask(member, asha, trip(day, asha, 9, 'Amar Mahal', RC));
  const [{ bookingid }] = await trips(db, asha, day(9));
  await decide(staff, bookingid, 'proceed for payment', { charges: 700 });
  assert.equal((await trips(db, asha, day(9)))[0].status, 'confirmed', 'credit covers the fare');
  assert.equal(await travelCredit(db, asha), 0);
  assert.ok((await decide(staff, bookingid, 'confirmed')).status >= 400, 'same status again');
  assert.ok((await decide(staff, bookingid, 'awaiting confirmation')).status >= 400);
});

journey('An unpaid fare is dropped after 24 hours, and a paid one is kept', async ({ world, day, member, staff, pay, later, sweep, db }) => {
  const { asha, dev } = world.people;
  const fare = async (who) => {
    await ask(member, who, trip(day, who, 9, 'Amar Mahal', RC));
    const [{ bookingid }] = await trips(db, who, day(9));
    await decide(staff, bookingid, 'proceed for payment', { charges: 700 });
    return bookingid;
  };
  const unpaid = await fare(asha);
  const paid = await fare(dev);
  await pay((await member('POST', '/razorpay/payv2', { cardno: dev.cardno, data: [{ bookingid: paid, category: 'travel' }] })).body.data);
  await later({ hours: 25 });
  await sweep();
  assert.equal((await trips(db, asha, day(9)))[0].status, 'admin cancelled', unpaid);
  assert.equal((await trips(db, dev, day(9)))[0].status, 'confirmed');
});

journey('Staff see that a rider leaving on the last day of an Adhyayan is leaving after it, whatever they answered', async ({ world, day, member, staff, db }) => {
  const { asha, dev } = world.people;
  const event = world.events.adhyayanFree;
  const res = await member('POST', '/mumukshu/booking', booking(asha, { booking_type: 'adhyayan', details: { shibir_ids: [event.id], mumukshus: [asha.cardno] } }, trip(day, asha, event.to, RC, DADAR)));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await ask(member, dev, trip(day, dev, event.to, RC, DADAR));
  const list = await staff('travelAdmin')('GET', `/admin/travel/upcoming?start_date=${day(event.to)}&end_date=${day(event.to)}&statuses=awaiting%20confirmation`);
  const flag = (who) => list.body.data.find((t) => t.cardno === who.cardno).has_confirmed_adhyayan;
  assert.deepEqual([Number(flag(asha)), Number(flag(dev))], [1, 0]);
});

journey('A rider put on a bus sees the bus, the stop time and the coordinator', async ({ world, day, member, staff, db }) => {
  const { asha, dev } = world.people;
  for (const who of [asha, dev]) await ask(member, who, trip(day, who, 6, DADAR, RC));
  const ids = [(await trips(db, asha, day(6)))[0].bookingid, (await trips(db, dev, day(6)))[0].bookingid];
  for (const id of ids) await decide(staff, id, 'confirmed');
  const desk = staff('travelAdmin');
  const bus = { event_date: day(6), bus_name: 'Morning Bus', capacity: 1, notes: '', stops: [{ stop_name: DADAR, stop_order: 1, timing: '07:00' }, { stop_name: RC, stop_order: 2, timing: '10:00' }] };
  const tooSmall = await desk('POST', '/admin/travel/bus-group', { ...bus, selected_bookingids: ids });
  assert.equal(tooSmall.body.capacityExceeded, true, 'more riders than seats');
  assert.equal((await db('SELECT id FROM travel_bus_group WHERE bus_name = ?', ['Morning Bus'])).length, 0, 'so no bus is made yet');
  const made = await desk('POST', '/admin/travel/bus-group', { ...bus, capacity: 2, selected_bookingids: ids });
  assert.ok(made.status < 300, JSON.stringify(made.body));
  const [{ id }] = await db('SELECT id FROM travel_bus_group WHERE bus_name = ?', ['Morning Bus']);
  const lead = await desk('PUT', '/admin/travel/bus-group/coordinator', { bus_group_id: id, bookingid: ids[1] });
  assert.ok(lead.status < 300, JSON.stringify(lead.body));
  const mine = (await myList(member, asha)).find((t) => t.bookingid === ids[0]);
  assert.deepEqual([mine.bus_name, mine.departure_time?.slice(0, 5), mine.coordinator_name], ['Morning Bus', '07:00', dev.name]);
});

journey('A ride that does not start or end at the Research Centre cannot be booked', async ({ world, day, member, db }) => {
  const { asha } = world.people;
  const res = await ask(member, asha, trip(day, asha, 9, DADAR, 'Airoli'));
  assert.equal((await trips(db, asha, day(9))).length, 0, `it was saved (${res.status})`);
}, { known: 'only the price preview checks that one end is the Research Centre; the booking itself saves any two places' });
