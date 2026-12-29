// Meals: who may book, what guests pay, the 8 PM cancel deadline, and the plate at the counter.
import { assert, journey } from '../journey.mjs';
import { booking, dmy, meals, stay, told, whatsappTo } from './app.mjs';

const book = (member, who, ...parts) => member('POST', '/mumukshu/booking', booking(who, ...parts));
const eaten = async (db, who, date) => {
  const [m] = await db('SELECT breakfast b, lunch l, dinner d FROM food_db WHERE cardno = ? AND date = ?', [who.cardno, date]);
  return m ? [m.b, m.l, m.d].map(Number).join('') : '';
};
const cancel = (member, who, date, mealType, bookedFor = who) =>
  member('PATCH', '/food/cancel', { cardno: who.cardno, food_data: [{ date, mealType, bookedFor: bookedFor.cardno }] });
const foodCredit = async (db, who) => {
  const [{ credits }] = await db('SELECT credits FROM card_db WHERE cardno = ?', [who.cardno]);
  return ((typeof credits === 'string' ? JSON.parse(credits) : credits) || {}).food || 0;
};
const guestMeals = (member, host, guest, day, from, to = from) =>
  member('POST', '/guest/booking', {
    cardno: host.cardno,
    primary_booking: { booking_type: 'food', details: { start_date: day(from), end_date: day(to), guestGroup: [{ guests: [guest.cardno], meals: ['breakfast', 'lunch', 'dinner'], spicy: 1, high_tea: 'TEA' }] } },
    addons: []
  });

journey('Meals need a stay: booked together they are free, outside the stay nothing is saved', async ({ world, day, member, db }) => {
  const { asha } = world.people;
  assert.equal((await book(member, asha, meals(day, asha, 5))).status, 400, 'no stay, no meals');
  assert.equal((await book(member, asha, stay(day, asha, 5, 7), meals(day, asha, 10, 11))).status, 400);
  assert.deepEqual(await db('SELECT bookingid FROM room_booking WHERE cardno = ? AND checkin = ?', [asha.cardno, day(5)]), [], 'the stay was not saved either');

  const res = await book(member, asha, stay(day, asha, 5, 7), meals(day, asha, 5, 7));
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.order.amount, 140000, 'only the room costs money');
  for (const n of [5, 6, 7]) assert.equal(await eaten(db, asha, day(n)), '111');
  assert.equal((await book(member, asha, meals(day, asha, 6, 6, ['lunch']))).status, 200);
  assert.equal(await eaten(db, asha, day(6)), '111', 'a later smaller booking does not take meals away');
});

journey('One meal can be cancelled on its own until 8 PM the day before', async ({ world, day, member, later, db }) => {
  const { rohan } = world.people;
  await book(member, rohan, meals(day, rohan, 1, 3));
  await later({ at: '19:55' });
  assert.equal((await cancel(member, rohan, day(1), 'lunch')).status, 200);
  assert.equal(await eaten(db, rohan, day(1)), '101');
  const list = await member('GET', `/food/get?cardno=${rohan.cardno}&page=1&date=${day(1)}`);
  assert.deepEqual(list.body.data.map((m) => m.mealType), ['breakfast', 'dinner']);

  await later({ at: '20:05' });
  const late = await cancel(member, rohan, day(1), 'dinner');
  assert.equal(late.status, 400);
  assert.match(late.body.message, /8:00 PM/);
  assert.equal(await eaten(db, rohan, day(1)), '101');
  assert.equal((await cancel(member, rohan, day(2), 'dinner')).status, 200, 'the day after is still open');
  assert.equal(await eaten(db, rohan, day(2)), '110');
});

journey('A guest pays per meal; a cancelled meal comes back as credit and is spent on the next one', async ({ world, day, member, pay, db, sent }) => {
  const { asha, tara } = world.people;
  const res = await guestMeals(member, asha, tara, day, 5);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.amount, 30000, '60 + 120 + 120');
  const s = await sent((s) => whatsappTo(s, asha).length && whatsappTo(s, tara).length);
  assert.ok(told(s, asha, tara.name), 'the host is asked to pay for the guest');
  await pay(res.body.data);
  const [{ id }] = await db('SELECT id FROM food_db WHERE cardno = ? AND date = ?', [tara.cardno, day(5)]);
  const paid = () => db("SELECT cardno, status, amount FROM transactions WHERE bookingid = ? ORDER BY category", [id]);
  assert.deepEqual((await paid()).map((t) => [t.cardno, t.status]), Array(3).fill([asha.cardno, 'completed']));

  assert.equal((await guestMeals(member, asha, tara, day, 5)).body.data.amount, 0, 'the same meals are not charged twice');
  assert.equal((await cancel(member, asha, day(5), 'lunch', tara)).status, 200);
  assert.equal(await eaten(db, tara, day(5)), '101');
  assert.equal(await foodCredit(db, asha), 120);
  await cancel(member, asha, day(5), 'lunch', tara);
  assert.equal(await foodCredit(db, asha), 120, 'cancelling twice gives no more');

  const next = await guestMeals(member, asha, tara, day, 6);
  assert.equal(next.body.data.amount, 18000, '300 less 120 of credit');
  assert.equal(await foodCredit(db, asha), 0);
});

journey('Residents book meals without a stay and get no messages about them; others without a stay are refused', async ({ world, day, member, db, sent }) => {
  const { rohan, mira, dev } = world.people;
  for (const who of [rohan, mira]) {
    const res = await book(member, who, meals(day, who, 9));
    assert.equal(res.status, 200, who.name);
    assert.equal(res.body.order.amount, 0);
    assert.equal(await eaten(db, who, day(9)), '111');
  }
  assert.equal((await book(member, dev, meals(day, dev, 9))).status, 400);
  assert.equal((await book(member, rohan, meals(day, rohan, -2))).status, 400, 'not in the past');
  // Dev's stay gives a message to compare against.
  await book(member, dev, stay(day, dev, 9, 10), meals(day, dev, 9));
  const s = await sent((s) => whatsappTo(s, dev).length >= 2);
  assert.ok(told(s, dev, dmy(day(9))));
  assert.equal(whatsappTo(s, rohan).length, 0);
});

journey('The counter serves a booked meal once, at meal time only', async ({ world, later, staff, db }) => {
  const { hetal, asha } = world.people;
  const desk = staff('foodAdmin');
  const plate = (who) => desk('POST', `/admin/food/issue/${who.cardno}`, {});
  await later({ at: '12:30' });
  assert.equal((await plate(hetal)).status, 200);
  const [m] = await db('SELECT lunch_plate_issued l, dinner_plate_issued d FROM food_db WHERE cardno = ? AND date = ?', [hetal.cardno, world.today]);
  assert.deepEqual([Number(m.l), Number(m.d)], [1, 0]);
  assert.ok((await plate(hetal)).status >= 400, 'no second lunch');
  assert.ok((await plate(asha)).status >= 400, 'nothing booked');
  await later({ at: '08:00' });
  assert.ok((await plate(hetal)).status >= 400, 'she booked no breakfast today');
  await later({ at: '19:30' });
  assert.ok((await plate(hetal)).status >= 400, 'dinner is over');
});

journey('The menu shows from today on, and meals cancelled by staff are not bound by the deadline', async ({ world, day, member, staff, later, db }) => {
  const { rohan } = world.people;
  const menu = await member('GET', `/food/menu?cardno=${rohan.cardno}`);
  assert.equal(Object.keys(menu.body.data)[0], world.today);
  assert.equal(menu.body.data[day(1)][1].name, 'Dal, Rice, Rotli, Shaak');
  await later({ at: '22:00' });
  const desk = staff('foodAdmin');
  const [{ id }] = await db('SELECT id FROM food_db WHERE cardno = ? AND date = ?', [rohan.cardno, day(1)]);
  const res = await desk('PUT', '/admin/food/cancel_multiple', { meals: [{ bookingid: id, mealType: 'dinner' }] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(await eaten(db, rohan, day(1)), '110');
});
