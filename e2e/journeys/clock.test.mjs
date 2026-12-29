// Everything the server does on its own by the clock: cancelling unpaid bookings, the kitchen's meal count
// messages and the warning when WiFi codes run low.
import { assert, journey } from '../journey.mjs';
import { adhyayan, booking, dmy, emailOf, mailTo, stay, utsav, whatsappTo } from './app.mjs';

const statusOf = async (db, table, bookingid) => (await db(`SELECT status FROM ${table} WHERE bookingid = ?`, [bookingid]))[0]?.status;
const seatsLeft = async (db, table, id) => (await db(`SELECT available_seats n FROM ${table} WHERE id = ?`, [id]))[0].n;
const quiet = (s) => ({ whatsapp: s.whatsapp.length, email: s.email.length });

journey('Every kind of unpaid booking is cancelled after 24 hours and not before; paid and pay-at-office ones stay', async ({ world, day, member, later, sweep, db, sent }) => {
  const { bhavin, nitin, asha } = world.people;
  const B = world.bookings;
  const flat = await member('POST', '/mumukshu/booking', booking(nitin, {
    booking_type: 'flat', details: { checkin_date: day(5), checkout_date: day(7), mumukshus: [asha.cardno] }
  }));
  assert.equal(flat.status, 200, JSON.stringify(flat.body));
  const flatStatus = async () => (await db('SELECT status FROM flat_booking WHERE cardno = ? AND checkin = ?', [asha.cardno, day(5)]))[0].status;
  const unpaid = async () => [
    await statusOf(db, 'room_booking', B.bhavinStay), await statusOf(db, 'travel_db', B.bhavinTravel),
    await statusOf(db, 'shibir_booking_db', B.bhavinAdhyayan), await statusOf(db, 'utsav_booking', B.bhavinUtsav), await flatStatus()
  ];
  const before = await unpaid();
  const seats = [await seatsLeft(db, 'shibir_db', world.events.adhyayan.id), await seatsLeft(db, 'utsav_db', world.events.utsav.id)];

  await later({ hours: 23 });
  await sweep();
  assert.deepEqual(await unpaid(), before, 'still inside the 24 hours');

  await later({ hours: 2 });
  await sweep();
  assert.deepEqual(await unpaid(), Array(5).fill('admin cancelled'));
  assert.deepEqual([await seatsLeft(db, 'shibir_db', world.events.adhyayan.id), await seatsLeft(db, 'utsav_db', world.events.utsav.id)], seats.map((n) => n + 1));
  const kept = [
    await statusOf(db, 'room_booking', B.hetalStay), await statusOf(db, 'room_booking', B.samStay),
    await statusOf(db, 'shibir_booking_db', B.hetalAdhyayan), await statusOf(db, 'utsav_booking', B.trickyUtsav)
  ];
  assert.deepEqual(kept, ['pending checkin', 'pending', 'confirmed', 'cash pending']);

  const told = (s) => mailTo(s, emailOf(world, bhavin)).some((m) => /cancel/i.test(m.subject)) && whatsappTo(s, bhavin).length >= 3;
  const s = await sent(told);
  assert.ok(told(s), `Bhavin is told: ${JSON.stringify(whatsappTo(s, bhavin))}`);
  const after = quiet(s);
  await sweep();
  assert.deepEqual(quiet(await sent()), after, 'a second run cancels and sends nothing again');
  assert.equal(await seatsLeft(db, 'utsav_db', world.events.utsav.id), seats[1] + 1);
});

journey('A guest’s unpaid stay and meals go together', async ({ world, day, member, later, sweep, db }) => {
  const { asha, tara } = world.people;
  const res = await member('POST', '/guest/booking', {
    cardno: asha.cardno,
    primary_booking: { booking_type: 'room', details: { checkin_date: day(9), checkout_date: day(10), guestGroup: [{ guests: [tara.cardno], roomType: 'nac' }] } },
    addons: [{ booking_type: 'food', details: { start_date: day(9), end_date: day(10), guestGroup: [{ guests: [tara.cardno], meals: ['breakfast', 'lunch', 'dinner'], spicy: 1, high_tea: 'TEA' }] } }]
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const meals = async () => (await db('SELECT COUNT(*) n FROM food_db WHERE cardno = ? AND date >= ? AND (breakfast OR lunch OR dinner)', [tara.cardno, day(9)]))[0].n;
  assert.equal(await meals(), 2);
  await later({ hours: 25 });
  await sweep();
  assert.equal(await meals(), 0);
  assert.equal((await db('SELECT status FROM room_booking WHERE cardno = ? AND checkin = ?', [tara.cardno, day(9)]))[0].status, 'admin cancelled');
  assert.equal((await db("SELECT COUNT(*) n FROM transactions WHERE cardno = ? AND status = 'pending'", [asha.cardno]))[0].n, 0);
});

journey('An unpaid Utsav package loses its own meals only', async ({ world, day, member, later, sweep, db }) => {
  const { asha } = world.people;
  const event = world.events.utsav;
  await member('POST', '/mumukshu/booking', booking(asha, stay(day, asha, 9, 11)));
  await member('POST', '/mumukshu/booking', booking(asha, adhyayan(world.events.adhyayanFree, asha), {
    booking_type: 'food',
    details: { start_date: day(20), end_date: day(21), mumukshuGroup: [{ mumukshus: [asha.cardno], meals: ['lunch'], spicy: 1, high_tea: 'TEA' }] }
  }));
  await member('POST', '/mumukshu/booking', booking(asha, utsav(event, world.packages.utsavShort, asha)));
  const days = async () => (await db('SELECT date FROM food_db WHERE cardno = ? AND date >= ? AND (breakfast OR lunch OR dinner) ORDER BY date', [asha.cardno, day(15)])).map((r) => r.date);
  assert.deepEqual(await days(), [20, 21, event.from + 3, event.from + 4].map(day));
  await later({ hours: 25 });
  await sweep();
  assert.deepEqual(await days(), [day(20), day(21)]);
});

journey('At 9 PM the kitchen gets tomorrow’s count; at 10 and 11 PM only a change is sent, to the cook', async ({ world, day, staff, later, control, db, sent }) => {
  const kitchen = ['0002849952', '0012754172', '0002823407'];
  const phones = ['5777777701', '5777777702', '5777777703'];
  for (const [i, cardno] of kitchen.entries()) {
    await db("INSERT INTO card_db (cardno, issuedto, gender, mobno, country, res_status, status, password, updatedBy, createdAt, updatedAt) VALUES (?, 'Kitchen', 'M', ?, 'India', 'MUMUKSHU', 'offprem', 'x', 'admin', NOW(), NOW())", [cardno, phones[i]]);
  }
  const counts = async () => {
    const [one] = await db('SELECT SUM(breakfast) b, SUM(lunch) l, SUM(dinner) d FROM food_db WHERE date = ?', [day(1)]);
    const [bulk] = await db('SELECT SUM(breakfast) b, SUM(lunch) l, SUM(dinner) d FROM bulk_food_booking WHERE date = ?', [day(1)]);
    return ['b', 'l', 'd'].map((k) => String(Number(one[k] || 0) + Number(bulk[k] || 0)));
  };
  const messages = (s) => s.whatsapp.filter((m) => m.template === 'daily_kitchen_meal_count');
  const run = (when) => control('POST /jobs', { when });

  await later({ at: '21:00' });
  await run('0 21 * * *');
  const first = messages(await sent((s) => messages(s).length >= 3));
  assert.deepEqual(first.map((m) => m.to.slice(-10)).sort(), phones);
  assert.deepEqual(first[0].text, [dmy(day(1)), ...(await counts())]);

  await later({ at: '22:00' });
  await run('0 22 * * *');
  assert.equal(messages(await sent()).length, 3, 'nothing changed');

  const extra = await staff('foodAdmin')('POST', '/admin/food/bulk_booking', {
    cardno: world.people.rohan.cardno, date: day(1), guestCount: 5, breakfast: 0, lunch: 5, dinner: 0, department: 'Raj Sharan'
  });
  assert.ok(extra.status < 300, JSON.stringify(extra.body));
  await later({ at: '23:00' });
  await run('0 23 * * *');
  const all = messages(await sent((s) => messages(s).length >= 4));
  assert.equal(all.length, 4);
  assert.ok(all[3].to.endsWith(phones[2]), 'only the cook');
  assert.deepEqual(all[3].text, [dmy(day(1)), ...(await counts())]);
});

journey('Staff are warned once when WiFi codes drop below 50, and again only after a refill', async ({ sweep, db, sent }) => {
  const warnings = async (atLeast = 0) => {
    const of = (s) => s.whatsapp.filter((m) => m.template === 'temp_wifi_code_alert');
    return of(await sent((s) => of(s).length >= atLeast)).map((m) => m.text);
  };
  const leave = (n) => db("UPDATE wifi_pwd SET status = IF(pwd_id IN (SELECT pwd_id FROM (SELECT pwd_id FROM wifi_pwd WHERE cardno IS NULL ORDER BY pwd_id LIMIT ?) x), 'active', 'inactive')", [n]);
  await sweep();
  assert.deepEqual(await warnings(), []);
  await leave(49);
  await sweep();
  assert.deepEqual(await warnings(1), [['49']]);
  await sweep();
  assert.equal((await warnings()).length, 1, 'once');
  await leave(55);
  await sweep();
  await leave(12);
  await sweep();
  assert.deepEqual(await warnings(2), [['49'], ['12']]);
});
