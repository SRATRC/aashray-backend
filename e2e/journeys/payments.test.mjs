// Money: a booking is confirmed only when Razorpay says the right amount was paid, once.
import { assert, journey } from '../journey.mjs';
import { adhyayan, booking, dmy, emailOf, mailTo, stay, told, whatsappTo } from './app.mjs';

const twoNights = (world, day, who = world.people.asha, from = 5) => booking(who, stay(day, who, from, from + 2));
const stayOf = async (db, who, checkin) =>
  (await db('SELECT bookingid, status, roomno FROM room_booking WHERE cardno = ? AND checkin = ?', [who.cardno, checkin]))[0];
const chargesOf = (db, who) =>
  db('SELECT bookingid, category, amount, discount, status, razorpay_order_id FROM transactions WHERE cardno = ? AND createdAt > NOW() - INTERVAL 3 DAY ORDER BY id', [who.cardno]);
const credits = async (db, who) => {
  const [{ credits: c }] = await db('SELECT credits FROM card_db WHERE cardno = ?', [who.cardno]);
  return (typeof c === 'string' ? JSON.parse(c) : c) || {};
};
const confirmations = (s, who) => whatsappTo(s, who).filter((m) => m.text.includes('pending checkin')).length;
const waitingList = (member, who) =>
  member('GET', `/profile/transactions?cardno=${who.cardno}&page=1&page_size=100&status=pending,cash%20pending,failed`);
const payNow = (member, who, ...ids) =>
  member('POST', '/razorpay/payv2', { cardno: who.cardno, data: ids.map(([bookingid, category]) => ({ bookingid, category })) });

journey('A paid stay is confirmed and the member is told', async ({ world, day, member, pay, db, sent }) => {
  const { asha } = world.people;
  const { status, body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  assert.equal(status, 200);
  const { order } = body;
  assert.equal(order.amount, 140000, 'two nights at 700, in paise');
  const before = await stayOf(db, asha, day(5));
  assert.equal(before.status, 'pending');
  assert.ok(world.rooms.women.includes(before.roomno), `${before.roomno} is a room for women`);

  assert.equal((await pay(order)).status, 200);
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending checkin');
  const [money] = await db('SELECT amount, status, razorpay_order_id FROM transactions WHERE bookingid = ?', [before.bookingid]);
  assert.deepEqual([Number(money.amount), money.status, money.razorpay_order_id], [1400, 'completed', order.id]);
  const s = await sent((s) => confirmations(s, asha) && mailTo(s, emailOf(world, asha)).some((m) => /confirmed/i.test(m.subject)));
  assert.ok(told(s, asha, asha.name, dmy(day(5)), dmy(day(7)), 'pending checkin'), 'WhatsApp names her and the dates');
  assert.ok(mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed'));
});

journey('Paying less than the price does not confirm the stay', async ({ world, day, member, pay, db }) => {
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  await pay(body.order, { amount: 100 });
  assert.equal((await stayOf(db, world.people.asha, day(5))).status, 'pending');
});

journey('The same payment message three times confirms once and tells the member once', async ({ world, day, member, pay, db, sent }) => {
  const { asha } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  assert.equal((await pay(body.order, { times: 3 })).status, 200);
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending checkin');
  assert.deepEqual((await chargesOf(db, asha)).filter((t) => t.razorpay_order_id === body.order.id).map((t) => [Number(t.amount), t.status]), [[1400, 'completed']]);
  const s = await sent((s) => confirmations(s, asha));
  assert.equal(confirmations(s, asha), 1);
  assert.equal(mailTo(s, emailOf(world, asha)).filter((m) => m.subject === 'Bookings confirmed').length, 1);
});

journey('Paying the same booking twice settles one charge and a third attempt is refused', async ({ world, day, member, pay, db }) => {
  const { asha } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  await pay(body.order);
  assert.equal((await pay(body.order)).status, 200);
  const { bookingid, status } = await stayOf(db, asha, day(5));
  assert.equal(status, 'pending checkin');
  assert.equal((await db('SELECT id FROM transactions WHERE bookingid = ?', [bookingid])).length, 1);
  assert.equal((await payNow(member, asha, [bookingid, 'room'])).status, 404, 'there is nothing left to pay');
});

journey('A failed payment keeps the stay waiting for money, and the next try confirms it', async ({ world, day, member, pay, db, sent }) => {
  const { asha } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  await pay(body.order, { status: 'failed' });
  const { bookingid, status } = await stayOf(db, asha, day(5));
  assert.equal(status, 'pending');
  const list = await waitingList(member, asha);
  assert.deepEqual(list.body.data.map((x) => [x.bookingid, x.status, x.amount]), [[bookingid, 'failed', 1400]]);

  const again = await payNow(member, asha, [bookingid, 'room']);
  assert.equal(again.status, 200);
  assert.equal(again.body.data.amount, 140000);
  await pay(again.body.data);
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending checkin');
  assert.equal(confirmations(await sent((s) => confirmations(s, asha)), asha), 1);
});

journey('A payment message Razorpay does not back up changes nothing', async ({ world, day, member, pay, db }) => {
  const { asha } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  const invented = {
    event: 'payment.captured',
    payload: { payment: { entity: { id: 'pay_invented', order_id: body.order.id, amount: 140000, currency: 'INR', status: 'captured' } } }
  };
  assert.ok((await member('POST', '/razorpay/verifyPayment', invented)).status >= 400, 'Razorpay has no such payment');

  // A real failed payment, replayed with the word changed to "captured".
  await pay(body.order, { status: 'failed' });
  const [{ json }] = await db('SELECT json FROM razorpay_webhook WHERE order_id = ?', [body.order.id]);
  const forged = typeof json === 'string' ? JSON.parse(json) : json;
  forged.payload.payment.entity.status = 'captured';
  await member('POST', '/razorpay/verifyPayment', forged);
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending');

  // And a payment for an order that has no booking.
  forged.payload.payment.entity.amount = 1;
  assert.ok((await member('POST', '/razorpay/verifyPayment', forged)).status >= 400, 'the amount differs from Razorpay');
  assert.equal((await chargesOf(db, asha)).find((t) => t.razorpay_order_id === body.order.id).status, 'failed');
});

journey('Paying after the 24-hour cancel does not bring the stay back', async ({ world, day, member, pay, later, sweep, db, sent }) => {
  const { asha } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  const { bookingid } = await stayOf(db, asha, day(5));
  await later({ hours: 25 });
  await sweep();
  assert.equal((await stayOf(db, asha, day(5))).status, 'admin cancelled');
  assert.equal((await payNow(member, asha, [bookingid, 'room'])).status, 404);

  assert.equal((await pay(body.order)).status, 200);
  assert.equal((await stayOf(db, asha, day(5))).status, 'admin cancelled');
  assert.equal((await db('SELECT status FROM transactions WHERE bookingid = ?', [bookingid]))[0].status, 'admin cancelled');
  const s = await sent((s) => mailTo(s, emailOf(world, asha)).length > 1);
  assert.equal(confirmations(s, asha), 0, 'she is never told it is confirmed');
});

journey('An unpaid item older than 24 hours cannot be paid, even before the sweep runs', async ({ world, day, member, later, db }) => {
  const { asha } = world.people;
  await member('POST', '/mumukshu/booking', { ...twoNights(world, day), pay_later: true });
  const { bookingid } = await stayOf(db, asha, day(5));
  await later({ hours: 25 });
  const late = await payNow(member, asha, [bookingid, 'room']);
  assert.equal(late.status, 400);
  assert.match(late.body.message, /expired/i);
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending');
});

journey('Credit that covers the whole stay confirms it, and cancelling gives all of it back', async ({ world, day, member, db }) => {
  const { pooja } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day, pooja));
  assert.equal(body.order.amount, 0);
  const { bookingid, status } = await stayOf(db, pooja, day(5));
  assert.equal(status, 'pending checkin');
  assert.equal((await credits(db, pooja)).room, 3600);

  assert.equal((await member('POST', '/stay/cancel', { cardno: pooja.cardno, bookingid })).status, 200);
  assert.equal((await credits(db, pooja)).room, 5000);
  assert.equal((await member('POST', '/stay/cancel', { cardno: pooja.cardno, bookingid })).status, 404, 'a second cancel is refused');
  assert.equal((await credits(db, pooja)).room, 5000, 'and gives no more credit');
});

journey('The cancel message states the credit that was returned', async ({ world, day, member, db, sent }) => {
  const { pooja } = world.people;
  await member('POST', '/mumukshu/booking', twoNights(world, day, pooja));
  const { bookingid } = await stayOf(db, pooja, day(5));
  await member('POST', '/stay/cancel', { cardno: pooja.cardno, bookingid });
  const s = await sent((s) => whatsappTo(s, pooja).some((m) => m.text.includes('cancelled')));
  assert.equal(whatsappTo(s, pooja).find((m) => m.text.includes('cancelled')).text.at(-1), '1400');
}, { known: 'after a member cancels a stay paid with credit, the WhatsApp says 0 (or only the cash part) instead of the credit returned' });

journey('Part credit, part money: an unpaid cancel returns the credit, a paid cancel returns the full price', async ({ world, day, member, pay, db }) => {
  const { pooja } = world.people;
  await db('UPDATE card_db SET credits = ? WHERE cardno = ?', [JSON.stringify({ room: 500 }), pooja.cardno]);
  const first = await member('POST', '/mumukshu/booking', twoNights(world, day, pooja));
  assert.equal(first.body.order.amount, 90000, '1400 less 500 of credit');
  assert.equal((await credits(db, pooja)).room, undefined);
  await member('POST', '/stay/cancel', { cardno: pooja.cardno, bookingid: (await stayOf(db, pooja, day(5))).bookingid });
  assert.equal((await credits(db, pooja)).room, 500, 'only what she had put in');

  const second = await member('POST', '/mumukshu/booking', twoNights(world, day, pooja, 9));
  await pay(second.body.order);
  await member('POST', '/stay/cancel', { cardno: pooja.cardno, bookingid: (await stayOf(db, pooja, day(9))).bookingid });
  assert.equal((await credits(db, pooja)).room, 1400, '900 paid plus 500 of credit');
});

journey('A member abroad owes money at the office, is never auto-cancelled, and can check in once staff take it', async ({ world, day, member, staff, later, sweep, db }) => {
  const { sam } = world.people;
  assert.equal((await member('POST', '/mumukshu/booking', twoNights(world, day, sam, 15))).status, 200);
  const { bookingid } = await stayOf(db, sam, day(15));
  assert.equal((await db('SELECT status FROM transactions WHERE bookingid = ?', [bookingid]))[0].status, 'cash pending');
  await later({ hours: 30 });
  await sweep();
  assert.equal((await stayOf(db, sam, day(15))).status, 'pending');

  const desk = staff('roomAdmin');
  assert.ok((await desk('PUT', `/admin/stay/checkin/${bookingid}`)).status >= 400, 'no check-in while money is owed');
  const paid = await desk('PUT', '/admin/stay/update_booking_status', { bookingid, status: 'pending checkin', description: 'cash at office' });
  assert.equal(paid.status, 200, JSON.stringify(paid.body));
  assert.equal((await stayOf(db, sam, day(15))).status, 'pending checkin');
  assert.match((await db('SELECT status FROM transactions WHERE bookingid = ?', [bookingid]))[0].status, /completed/);
});

journey('A member abroad is not sent to online checkout when booking', async ({ world, day, member }) => {
  const { sam } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day, sam, 15));
  assert.equal(body.order?.id, undefined);
}, { known: 'a member registered outside India still gets a Razorpay order at booking, which the rules say is not created' });

journey('Pay later, then pay the stay and the Adhyayan together', async ({ world, day, member, pay, db, sent }) => {
  const { asha, dev } = world.people;
  const event = world.events.adhyayan;
  const first = await member('POST', '/mumukshu/booking', { ...twoNights(world, day), pay_later: true });
  const second = await member('POST', '/mumukshu/booking', { ...booking(asha, adhyayan(event, asha)), pay_later: true });
  assert.deepEqual([first.body.order.id, second.body.order.id], [undefined, undefined], 'no checkout yet');
  const owed = (await waitingList(member, asha)).body.data;
  assert.deepEqual(owed.map((x) => [x.category, x.amount]).sort(), [['adhyayan', 500], ['room', 1400]]);
  const items = owed.map((x) => [x.bookingid, x.category]);

  assert.equal((await payNow(member, dev, ...items)).status, 404, 'someone else cannot take over her payments');
  const one = await payNow(member, asha, ...items);
  assert.equal(one.body.data.amount, 190000);
  assert.equal((await payNow(member, asha, ...items)).body.data.id, one.body.data.id, 'tapping pay again reuses the order');
  await pay(one.body.data);
  const [seat] = await db('SELECT status FROM shibir_booking_db WHERE cardno = ? AND shibir_id = ?', [asha.cardno, event.id]);
  assert.equal(seat.status, 'confirmed');
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending checkin');
  assert.equal((await waitingList(member, asha)).body.data.length, 0);
  const s = await sent((s) => mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed'));
  assert.ok(mailTo(s, emailOf(world, asha)).some((m) => m.subject === 'Bookings confirmed' && m.body.includes(event.name)));
});

journey('With Razorpay down nothing is half booked, and pay later still works', async ({ world, day, member, control, db }) => {
  const { asha } = world.people;
  const event = world.events.adhyayan;
  const seats = async () => (await db('SELECT available_seats FROM shibir_db WHERE id = ?', [event.id]))[0].available_seats;
  const free = await seats();
  const wanted = booking(asha, stay(day, asha, 12, 14), adhyayan(event, asha));
  await control('POST /outside', { razorpay: 'down' });
  assert.ok((await member('POST', '/mumukshu/booking', wanted)).status >= 500);
  assert.equal(await stayOf(db, asha, day(12)), undefined);
  assert.equal((await chargesOf(db, asha)).filter((t) => t.status === 'pending').length, 0);
  assert.equal(await seats(), free, 'the seat was not used up');

  assert.equal((await member('POST', '/mumukshu/booking', { ...wanted, pay_later: true })).status, 200);
  assert.equal((await stayOf(db, asha, day(12))).status, 'pending');
  assert.equal(await seats(), free - 1);
});

journey('A payment message that arrives while Razorpay cannot be asked succeeds when sent again', async ({ world, day, member, pay, control, db }) => {
  const { asha } = world.people;
  const { body } = await member('POST', '/mumukshu/booking', twoNights(world, day));
  await control('POST /outside', { razorpay: 'down' });
  assert.ok((await pay(body.order)).status >= 500, 'Razorpay must be told to send it again');
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending');
  await control('POST /outside', { razorpay: 'up' });
  const [{ json }] = await db('SELECT json FROM razorpay_webhook WHERE order_id = ?', [body.order.id]);
  assert.equal((await member('POST', '/razorpay/verifyPayment', typeof json === 'string' ? JSON.parse(json) : json)).status, 200);
  assert.equal((await stayOf(db, asha, day(5))).status, 'pending checkin');
});
