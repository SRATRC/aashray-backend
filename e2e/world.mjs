// The made-up Research Centre every end-to-end test starts from. Nobody here is real, so it is safe to publish.
// Dates are relative to today in India. Phone numbers start with 5, a range India never gives out.
// Tests refer to people and events by the names exported here, not by raw ids.
import bcrypt from 'bcrypt';
import * as C from '../config/constants.js';
import * as M from '../models/associations.js';
import sequelize from '../config/database.js';
import SatshrutConfig from '../models/satshrut_config.model.js';
import SatshrutSession from '../models/satshrut_sessions.model.js';
import ShortLink from '../models/short_link.model.js';
import FoodRate from '../models/food_rate.model.js';

export const PASSWORD = 'Aashray@123';
const BY = 'admin';

export const indiaDay = (days = 0) =>
  new Date(Date.now() + 5.5 * 3600e3 + days * 86400e3).toISOString().slice(0, 10);
const yearsAgo = (years) => `${Number(indiaDay().slice(0, 4)) - years}-01-15`;
const monthOf = (date) => new Date(`${date}T00:00:00Z`).toLocaleString('en-US', { month: 'long', timeZone: 'UTC' });

/** Everyone in the test world: what makes each person useful to a test. */
export const PEOPLE = {
  asha: { cardno: '1000000101', name: 'Asha Mehta', gender: 'F', age: 34, about: 'ordinary Mumukshu, the main tester' },
  dev: { cardno: '1000000102', name: 'Dev Mehta', gender: 'M', age: 36, about: 'ordinary Mumukshu, books with Asha' },
  leela: { cardno: '1000000103', name: 'Leela Shah', gender: 'F', age: 68, about: 'senior citizen' },
  kishor: { cardno: '1000000104', name: 'Kishor Shah', gender: 'M', age: 71, about: 'senior citizen' },
  rohan: { cardno: '1000000105', name: 'Rohan Doshi', gender: 'M', age: 45, res: C.STATUS_RESIDENT, status: C.STATUS_ONPREM, about: 'permanent resident' },
  mira: { cardno: '1000000106', name: 'Mira Kothari', gender: 'F', age: 29, res: C.STATUS_SEVA_KUTIR, status: C.STATUS_ONPREM, about: 'Seva Kutir member' },
  nitin: { cardno: '1000000107', name: 'Nitin Parekh', gender: 'M', age: 52, about: 'owns flat 101' },
  sam: { cardno: '1000000108', name: 'Sam Jhaveri', gender: 'M', age: 40, country: 'United States of America', about: 'lives abroad, pays at the office' },
  tara: { cardno: '1000000109', name: 'Tara Guest', gender: 'F', age: 31, res: C.STATUS_GUEST, about: "Asha's guest" },
  pooja: { cardno: '1000000110', name: 'Pooja Sanghvi', gender: 'F', age: 38, credits: { room: 5000, food: 600, travel: 900, utsav: 1500 }, about: 'has credits' },
  raj: { cardno: '1000000111', name: 'Raj Vora', gender: 'M', age: 27, about: 'has used 8 of the 9 nights' },
  nisha: { cardno: '1000000112', name: 'Nisha Gala', gender: 'F', age: 25, incomplete: true, about: 'new card, profile not filled in' },
  vikram: { cardno: '1000000113', name: 'Vikram Savla', gender: 'M', age: 48, status: C.STATUS_ONPREM, about: 'checked in, leaves today' },
  hetal: { cardno: '1000000114', name: 'Hetal Desai', gender: 'F', age: 42, about: 'arrives today, stay paid' },
  bhavin: { cardno: '1000000115', name: 'Bhavin Mody', gender: 'M', age: 33, about: 'has unpaid bookings' },
  jinal: { cardno: '1000000116', name: 'Jinal Nagda', gender: 'F', age: 30, about: 'on every waiting list' },
  chirag: { cardno: '1000000117', name: 'Chirag Lodha', gender: 'M', age: 39, about: 'attends the Adhyayan and Utsav running now' },
  sonal: { cardno: '1000000118', name: 'Sonal Bafna', gender: 'F', age: 44, about: 'attended the past Adhyayan and Utsav, owes feedback' },
  tricky: { cardno: '1000000119', name: 'O\'Neil <b>"Test"</b> & Co', gender: 'M', age: 50, about: 'name that breaks pages which do not escape text' },
  payal: { cardno: '1000000120', name: 'Payal Rambhia', gender: 'F', age: 36, about: 'co-owner of flat 102' }
};
for (const [i, person] of Object.values(PEOPLE).entries()) person.phone = String(5000000101 + i);

/** One staff login per role, all with PASSWORD. The username is the role. `admin` is the super admin. */
export const STAFF_ROLES = Object.entries(C).filter(([k]) => k.startsWith('ROLE_')).map(([, v]) => v);

export const ROOMS = {
  // Old building: ground floor 1-18, upper floor 19-36. New building: ground 37-48, upper 49-60.
  women: ['19A', '19B', '20A', '20B', '49A', '49B'],
  men: ['21A', '21B', '22A', '22B', '50A', '50B'],
  womenAc: ['51A', '51B'],
  menAc: ['52A', '52B'],
  seniorWomen: ['1A', '1B', '37A'],
  seniorMen: ['2A', '2B', '38A'],
  seniorWomenAc: ['39A'],
  seniorMenAc: ['40A'],
  blocked: ['23A']
};

export const EVENTS = {
  adhyayan: { id: 1, name: 'Atma Siddhi Adhyayan', from: 12, to: 14, amount: 500, seats: 20 },
  adhyayanFree: { id: 2, name: 'Bhakti Rahasya Adhyayan', from: 20, to: 21, amount: 0, seats: 20 },
  adhyayanFull: { id: 3, name: 'Moksha Marg Adhyayan', from: 26, to: 28, amount: 700, seats: 5, left: 0 },
  adhyayanNow: { id: 4, name: 'Chha Pad Adhyayan', from: -1, to: 1, amount: 500, seats: 20 },
  adhyayanPast: { id: 5, name: 'Apurva Avsar Adhyayan', from: -5, to: -3, amount: 500, seats: 20 },
  adhyayanKolkata: { id: 6, name: 'Kolkata Adhyayan', from: 16, to: 17, amount: 300, seats: 30, location: 'Kolkata' },
  adhyayanDhule: { id: 7, name: 'Dhule Adhyayan', from: 18, to: 19, amount: 300, seats: 30, location: 'Dhule' },
  adhyayanRajnandgaon: { id: 8, name: 'Rajnandgaon Adhyayan', from: 22, to: 23, amount: 300, seats: 30, location: 'Rajnandgaon' },
  utsav: { id: 1, name: 'Guru Purnima Utsav', from: 34, to: 38, seats: 100 },
  utsavFull: { id: 2, name: 'Janma Kalyanak Utsav', from: 48, to: 50, seats: 2, left: 0 },
  utsavNow: { id: 3, name: 'Diwali Utsav', from: -1, to: 2, seats: 50 },
  utsavPast: { id: 4, name: 'Paryushan Utsav', from: -9, to: -4, seats: 50 }
};
export const PACKAGES = {
  utsavWhole: { id: 1, utsav: 'utsav', name: 'Whole Utsav', from: 34, to: 38, amount: 4000 },
  utsavShort: { id: 2, utsav: 'utsav', name: 'Last Two Days', from: 37, to: 38, amount: 1800 },
  utsavFull: { id: 3, utsav: 'utsavFull', name: 'Whole Utsav', from: 48, to: 50, amount: 2500 },
  utsavNow: { id: 4, utsav: 'utsavNow', name: 'Whole Utsav', from: -1, to: 2, amount: 3000 },
  utsavPast: { id: 5, utsav: 'utsavPast', name: 'Whole Utsav', from: -9, to: -4, amount: 5000 }
};
/** The Research Centre is closed on these days, apart from the Utsav days. */
export const CLOSED = { from: 60, to: 63, reason: 'Annual maintenance' };

const booking = (n) => `e2e00000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const BOOKINGS = {
  ashaPastStay: booking(1), vikramStay: booking(2), hetalStay: booking(3), bhavinStay: booking(4), jinalStay: booking(5),
  rajStay: booking(6), hetalFlat: booking(7), jinalFlat: booking(8), samStay: booking(9), vikramFlat: booking(10),
  hetalTravel: booking(21), jinalTravel: booking(22), bhavinTravel: booking(23), devTravel: booking(24), kishorTravel: booking(25), chiragTravel: booking(26),
  hetalAdhyayan: booking(41), bhavinAdhyayan: booking(42), jinalAdhyayan: booking(43), chiragAdhyayan: booking(44), sonalAdhyayan: booking(45), kolkata: booking(46), dhule: booking(47), rajnandgaon: booking(48),
  hetalUtsav: booking(61), bhavinUtsav: booking(62), jinalUtsav: booking(63), chiragUtsav: booking(64), sonalUtsav: booking(65), leelaUtsav: booking(66), kishorUtsav: booking(67), trickyUtsav: booking(68),
  electrical: booking(81), housekeeping: booking(82), maintenance: booking(83),
  vikramMeals: booking(101)
};

let passwordHash;

export async function buildWorld() {
  passwordHash ||= bcrypt.hashSync(PASSWORD, 4);
  const p = Object.fromEntries(Object.entries(PEOPLE).map(([k, v]) => [k, v.cardno]));
  const day = indiaDay;
  const now = new Date();
  const daysAgo = (n) => new Date(now.getTime() - n * 86400e3);

  await M.CentreDb.bulkCreate(['Mumbai', 'Pune', 'Kolkata', 'Dhule', 'Rajnandgaon', 'Other'].map((name) => ({ name })));
  await M.Countries.bulkCreate([{ id: 1, name: 'India' }, { id: 2, name: 'United States of America' }]);
  await M.States.bulkCreate([{ id: 1, country_id: 1, name: 'Maharashtra' }, { id: 2, country_id: 1, name: 'Gujarat' }, { id: 3, country_id: 2, name: 'Massachusetts' }]);
  await M.Cities.bulkCreate([
    { state_id: 1, name: 'Mumbai' }, { state_id: 1, name: 'Pune' }, { state_id: 2, name: 'Ahmedabad' }, { state_id: 3, name: 'Boston' }
  ]);

  await M.CardDb.bulkCreate(
    Object.entries(PEOPLE).map(([key, x]) => ({
      cardno: x.cardno,
      issuedto: x.name,
      gender: x.gender,
      dob: x.incomplete ? null : yearsAgo(x.age),
      mobno: x.phone,
      email: x.incomplete ? null : `${key}@example.invalid`,
      idType: x.incomplete ? null : 'PAN',
      idNo: x.incomplete ? null : 'ABCDE1234F',
      address: x.incomplete ? null : '1 Test Lane',
      country: x.incomplete ? null : x.country || 'India',
      state: x.incomplete ? null : x.country ? 'Massachusetts' : 'Maharashtra',
      city: x.incomplete ? null : x.country ? 'Boston' : 'Mumbai',
      pin: x.incomplete ? null : '400001',
      center: x.incomplete ? null : 'Mumbai',
      pfp: x.incomplete ? null : process.env.E2E_PICTURE || 'https://e2e.s3.ap-south-1.amazonaws.com/pfp.png',
      status: x.status || C.STATUS_OFFPREM,
      res_status: x.res || C.STATUS_MUMUKSHU,
      credits: x.credits || null,
      password: passwordHash,
      updatedBy: BY
    }))
  );
  await M.GuestRelationship.bulkCreate([{ cardno: p.asha, guest: p.tara, type: 'friend', updatedBy: BY }]);
  await M.Departments.bulkCreate(
    ['Electrical', 'Housekeeping', 'Maintenance', 'Raj Prasad', 'Raj Sharan'].map((dept_name) => ({
      dept_name, dept_head: `${dept_name} Head`, dept_email: `${dept_name.replace(' ', '')}@example.invalid`, updatedBy: BY
    }))
  );

  await M.Roles.bulkCreate(STAFF_ROLES.map((name) => ({ name, updatedBy: BY })));
  await M.AdminUsers.bulkCreate([
    { id: 1, username: 'admin', password: passwordHash, cardno: p.rohan },
    ...STAFF_ROLES.map((username, i) => ({ id: i + 2, username, password: passwordHash })),
    { id: 90, username: 'left-the-team', password: passwordHash, status: C.STATUS_INACTIVE }
  ]);
  await M.AdminRoles.bulkCreate([
    { user_id: 1, role_name: C.ROLE_SUPER_ADMIN, updatedBy: BY },
    ...STAFF_ROLES.map((role_name, i) => ({ user_id: i + 2, role_name, updatedBy: BY }))
  ]);

  const bed = (list, gender, roomtype = 'nac', roomstatus = C.ROOM_STATUS_AVAILABLE) =>
    list.map((roomno) => ({ roomno, gender, roomtype, roomstatus, updatedBy: BY }));
  await M.RoomDb.bulkCreate([
    { roomno: 'NA', roomtype: 'NA', gender: 'NA', roomstatus: C.ROOM_STATUS_AVAILABLE, updatedBy: BY },
    { roomno: 'WL', roomtype: 'NA', gender: 'NA', roomstatus: C.ROOM_STATUS_AVAILABLE, updatedBy: BY },
    ...bed(ROOMS.women, 'F'), ...bed(ROOMS.men, 'M'), ...bed(ROOMS.womenAc, 'F', 'ac'), ...bed(ROOMS.menAc, 'M', 'ac'),
    ...bed(ROOMS.seniorWomen, 'SCF'), ...bed(ROOMS.seniorMen, 'SCM'), ...bed(ROOMS.seniorWomenAc, 'SCF', 'ac'), ...bed(ROOMS.seniorMenAc, 'SCM', 'ac'),
    ...bed(ROOMS.blocked, 'M', 'nac', C.ROOM_BLOCKED)
  ]);
  await M.FlatDb.bulkCreate([
    { flatno: 101, owner: p.nitin, updatedBy: BY, last_deep_cleaning: daysAgo(100), deep_cleaning_interval: 90 },
    { flatno: 102, owner: p.payal, updatedBy: BY, last_deep_cleaning: daysAgo(10), deep_cleaning_interval: 90 },
    { flatno: 102, owner: p.rohan, updatedBy: BY, last_deep_cleaning: daysAgo(10), deep_cleaning_interval: 90 }
  ]);
  await M.RoomAllocationPriority.bulkCreate([{ month: null, priority_order: 'OAG_1st,OAG_2nd,NAG_1st,NAG_2nd', updatedBy: BY }]);

  await M.BlockDates.bulkCreate([
    { checkin: day(CLOSED.from), checkout: day(CLOSED.to), comments: CLOSED.reason, updatedBy: BY },
    { checkin: day(EVENTS.utsav.from), checkout: day(EVENTS.utsav.to), comments: EVENTS.utsav.name, updatedBy: BY }
  ]);

  await FoodRate.bulkCreate([['breakfast', 60], ['lunch', 120], ['dinner', 120]].map(([mealtype, rate]) => ({ mealtype, rate, updatedBy: BY })));
  await M.Menu.bulkCreate(
    Array.from({ length: 40 }, (_, i) => i - 7).map((d) => ({
      date: day(d), breakfast: 'Poha, Chai', lunch: 'Dal, Rice, Rotli, Shaak', dinner: 'Khichdi, Kadhi', updatedBy: BY
    }))
  );

  const isUtsav = (key) => key.startsWith('utsav');
  const events = Object.entries(EVENTS);
  await M.ShibirDb.bulkCreate(
    events.filter(([k]) => !isUtsav(k)).map(([, e]) => ({
      id: e.id, name: e.name, speaker: 'Pujya Test Speaker', month: monthOf(day(e.from)), start_date: day(e.from), end_date: day(e.to),
      total_seats: e.seats, available_seats: e.left ?? e.seats - 2, food_allowed: 1, amount: e.amount,
      location: e.location || C.RESEARCH_CENTRE, comments: '', status: C.STATUS_OPEN, updatedBy: BY
    }))
  );
  await M.UtsavDb.bulkCreate(
    events.filter(([k]) => isUtsav(k)).map(([, e]) => ({
      id: e.id, name: e.name, start_date: day(e.from), end_date: day(e.to), month: monthOf(day(e.from)), total_seats: e.seats,
      available_seats: e.left ?? e.seats - 4, location: C.RESEARCH_CENTRE, comments: '', status: C.STATUS_OPEN,
      registration_deadline: day(e.from - 2), starting_meal: ['breakfast', 'lunch', 'dinner'], ending_meal: ['breakfast', 'lunch', 'dinner']
    }))
  );
  await M.UtsavPackagesDb.bulkCreate(
    Object.values(PACKAGES).map((x) => ({
      id: x.id, utsavid: EVENTS[x.utsav].id, name: x.name, start_date: day(x.from), end_date: day(x.to), amount: x.amount,
      starting_meal: ['breakfast', 'lunch', 'dinner'], ending_meal: ['breakfast', 'lunch', 'dinner'], updatedBy: BY
    }))
  );
  await M.ShibirSession.bulkCreate(
    [EVENTS.adhyayanNow, EVENTS.adhyayanPast].flatMap((e) =>
      [1, 2, 3].map((n) => ({ shibir_id: e.id, session_number: n, type: 'regular', date: day(e.from + n - 1), start_time: '10:00:00', updatedBy: BY }))
    )
  );

  const B = BOOKINGS;
  const stay = (bookingid, who, roomno, from, to, status, extra = {}) => ({
    bookingid, cardno: p[who], roomno, checkin: day(from), checkout: day(to), nights: to - from, roomtype: 'nac',
    gender: PEOPLE[who].gender, status, updatedBy: 'USER', ...extra
  });
  await M.RoomBooking.bulkCreate([
    stay(B.ashaPastStay, 'asha', '20A', -20, -18, C.ROOM_STATUS_CHECKEDOUT),
    stay(B.vikramStay, 'vikram', '21A', -2, 0, C.ROOM_STATUS_CHECKEDIN),
    stay(B.hetalStay, 'hetal', '19A', 0, 3, C.ROOM_STATUS_PENDING_CHECKIN),
    stay(B.bhavinStay, 'bhavin', '22A', 5, 7, C.STATUS_PAYMENT_PENDING),
    stay(B.jinalStay, 'jinal', 'WL', 6, 8, C.STATUS_WAITING, { hold_reason: C.HOLD_REASON.ROOM_UNAVAILABLE }),
    stay(B.rajStay, 'raj', '22B', -12, -4, C.ROOM_STATUS_CHECKEDOUT),
    stay(B.samStay, 'sam', '50A', 8, 10, C.STATUS_PAYMENT_PENDING)
  ]);
  const flat = (bookingid, who, flatno, from, to, status, extra = {}) => ({
    bookingid, cardno: p[who], bookedBy: p.nitin, flatno, checkin: day(from), checkout: day(to), nights: to - from, status, updatedBy: 'USER', ...extra
  });
  await M.FlatBooking.bulkCreate([
    flat(B.hetalFlat, 'hetal', 101, 15, 17, C.ROOM_STATUS_PENDING_CHECKIN),
    flat(B.jinalFlat, 'jinal', 101, 15, 27, C.STATUS_WAITING, { hold_reason: C.HOLD_REASON.ROLLING_WINDOW_LIMIT }),
    flat(B.vikramFlat, 'vikram', 101, -8, -6, C.ROOM_STATUS_CHECKEDOUT)
  ]);

  const trip = (bookingid, who, date, from, to, status, extra = {}) => ({
    bookingid, cardno: p[who], date: day(date), pickup_point: from, drop_point: to, type: 'regular', luggage: '1 Suitcase',
    total_people: 1, status, updatedBy: 'USER', ...extra
  });
  const RC = C.RESEARCH_CENTRE;
  await M.TravelDb.bulkCreate([
    trip(B.hetalTravel, 'hetal', 1, 'Dadar (Swaminarayan Temple)', RC, C.STATUS_CONFIRMED),
    trip(B.jinalTravel, 'jinal', 1, 'Dadar (Swaminarayan Temple)', RC, C.STATUS_WAITING),
    trip(B.bhavinTravel, 'bhavin', 1, RC, 'Airport Terminal 2', C.STATUS_PROCEED_FOR_PAYMENT, { arrival_time: '18:30' }),
    trip(B.devTravel, 'dev', 1, 'Amar Mahal', RC, C.STATUS_AWAITING_CONFIRMATION, { type: 'full', total_people: 3 }),
    trip(B.kishorTravel, 'kishor', 1, 'Dadar (Swaminarayan Temple)', RC, C.STATUS_CONFIRMED, { comments: '<i>window seat</i>' }),
    trip(B.chiragTravel, 'chirag', 1, RC, 'Dadar (Swaminarayan Temple)', C.STATUS_CONFIRMED, { leaving_post_adhyayan: 1 })
  ]);
  await M.TravelBusGroup.bulkCreate([
    { id: booking(31), event_date: day(1), bus_name: 'Bus 1', pickup_point: 'Dadar (Swaminarayan Temple)', drop_point: RC, coordinator_bookingid: B.hetalTravel, capacity: 40, notes: '', createdBy: 'admin' }
  ]);
  await M.TravelBusStops.bulkCreate([{ id: booking(32), bus_group_id: booking(31), stop_name: 'Dadar', stop_order: 1, timing: '07:00' }]);
  await M.TravelBusPassengers.bulkCreate([{ id: booking(33), bus_group_id: booking(31), bookingid: B.hetalTravel }]);

  const seat = (bookingid, who, event, status) => ({ bookingid, cardno: p[who], shibir_id: EVENTS[event].id, status, updatedBy: 'USER' });
  await M.ShibirBookingDb.bulkCreate([
    seat(B.hetalAdhyayan, 'hetal', 'adhyayan', C.STATUS_CONFIRMED),
    seat(B.bhavinAdhyayan, 'bhavin', 'adhyayan', C.STATUS_PAYMENT_PENDING),
    seat(B.jinalAdhyayan, 'jinal', 'adhyayanFull', C.STATUS_WAITING),
    seat(B.chiragAdhyayan, 'chirag', 'adhyayanNow', C.STATUS_CONFIRMED),
    seat(B.sonalAdhyayan, 'sonal', 'adhyayanPast', C.STATUS_CONFIRMED),
    seat(B.kolkata, 'dev', 'adhyayanKolkata', C.STATUS_CONFIRMED),
    seat(B.dhule, 'dev', 'adhyayanDhule', C.STATUS_CONFIRMED),
    seat(B.rajnandgaon, 'dev', 'adhyayanRajnandgaon', C.STATUS_CONFIRMED)
  ]);
  await M.ShibirAttendanceRecord.bulkCreate(
    [1, 2, 3].map((session_number) => ({ shibir_id: EVENTS.adhyayanPast.id, bookingid: B.sonalAdhyayan, cardno: p.sonal, session_number, attended: true, updatedBy: BY }))
  );
  await M.ShibirAttendanceDb.bulkCreate([
    { shibir_id: EVENTS.adhyayanPast.id, bookingid: B.sonalAdhyayan, cardno: p.sonal, days: 3, updatedBy: BY },
    { shibir_id: EVENTS.adhyayanNow.id, bookingid: B.chiragAdhyayan, cardno: p.chirag, days: 0, updatedBy: BY }
  ]);

  const joins = (bookingid, who, event, pack, status, extra = {}) => ({
    bookingid, cardno: p[who], utsavid: EVENTS[event].id, packageid: PACKAGES[pack].id, arrival: 'self', volunteer: 'none', status, updatedBy: 'USER', ...extra
  });
  await M.UtsavBooking.bulkCreate([
    joins(B.hetalUtsav, 'hetal', 'utsav', 'utsavWhole', C.STATUS_CONFIRMED),
    joins(B.bhavinUtsav, 'bhavin', 'utsav', 'utsavShort', C.STATUS_PAYMENT_PENDING),
    joins(B.leelaUtsav, 'leela', 'utsav', 'utsavWhole', C.STATUS_CONFIRMED, { volunteer: 'kitchen' }),
    joins(B.trickyUtsav, 'tricky', 'utsav', 'utsavWhole', C.STATUS_CASH_PENDING),
    joins(B.jinalUtsav, 'jinal', 'utsavFull', 'utsavFull', C.STATUS_WAITING),
    joins(B.chiragUtsav, 'chirag', 'utsavNow', 'utsavNow', C.ROOM_STATUS_CHECKEDIN, { roomno: '50B' }),
    joins(B.kishorUtsav, 'kishor', 'utsavNow', 'utsavNow', C.STATUS_CONFIRMED),
    joins(B.sonalUtsav, 'sonal', 'utsavPast', 'utsavPast', C.ROOM_STATUS_CHECKEDIN)
  ]);

  const pays = (who, bookingid, category, amount, status, extra = {}) => ({
    cardno: p[who], bookingid, category, amount, discount: 0, description: '', status, updatedBy: 'USER', ...extra
  });
  const DONE = C.STATUS_PAYMENT_COMPLETED;
  await M.Transactions.bulkCreate([
    pays('asha', B.ashaPastStay, C.TYPE_ROOM, 1400, DONE, { createdAt: daysAgo(20) }),
    pays('vikram', B.vikramStay, C.TYPE_ROOM, 1400, DONE, { createdAt: daysAgo(4) }),
    pays('hetal', B.hetalStay, C.TYPE_ROOM, 2100, DONE),
    pays('bhavin', B.bhavinStay, C.TYPE_ROOM, 1400, C.STATUS_PAYMENT_PENDING),
    pays('raj', B.rajStay, C.TYPE_ROOM, 5600, DONE, { createdAt: daysAgo(14) }),
    pays('sam', B.samStay, C.TYPE_ROOM, 1400, C.STATUS_CASH_PENDING),
    pays('nitin', B.hetalFlat, C.TYPE_FLAT, 1400, DONE),
    pays('hetal', B.hetalTravel, C.TYPE_TRAVEL, 600, DONE),
    pays('bhavin', B.bhavinTravel, C.TYPE_TRAVEL, 700, C.STATUS_PAYMENT_PENDING),
    pays('kishor', B.kishorTravel, C.TYPE_TRAVEL, 600, DONE),
    pays('chirag', B.chiragTravel, C.TYPE_TRAVEL, 600, DONE),
    pays('hetal', B.hetalAdhyayan, C.TYPE_ADHYAYAN, 500, DONE),
    pays('bhavin', B.bhavinAdhyayan, C.TYPE_ADHYAYAN, 500, C.STATUS_PAYMENT_PENDING),
    pays('chirag', B.chiragAdhyayan, C.TYPE_ADHYAYAN, 500, DONE),
    pays('sonal', B.sonalAdhyayan, C.TYPE_ADHYAYAN, 500, DONE),
    pays('dev', B.kolkata, C.TYPE_ADHYAYAN, 300, DONE),
    pays('dev', B.dhule, C.TYPE_ADHYAYAN, 300, DONE),
    pays('dev', B.rajnandgaon, C.TYPE_ADHYAYAN, 300, DONE),
    pays('hetal', B.hetalUtsav, C.TYPE_UTSAV, 4000, DONE),
    pays('bhavin', B.bhavinUtsav, C.TYPE_UTSAV, 1800, C.STATUS_PAYMENT_PENDING),
    pays('leela', B.leelaUtsav, C.TYPE_UTSAV, 4000, C.STATUS_CASH_COMPLETED),
    pays('tricky', B.trickyUtsav, C.TYPE_UTSAV, 4000, C.STATUS_CASH_PENDING),
    pays('chirag', B.chiragUtsav, C.TYPE_UTSAV, 3000, DONE),
    pays('kishor', B.kishorUtsav, C.TYPE_UTSAV, 3000, DONE),
    pays('sonal', B.sonalUtsav, C.TYPE_UTSAV, 5000, DONE)
  ]);

  const eats = (id, who, d, meals, extra = {}) => ({
    id, cardno: p[who], date: day(d), breakfast: meals.includes('b'), lunch: meals.includes('l'), dinner: meals.includes('d'),
    hightea: 'TEA', spicy: 1, updatedBy: 'USER', ...extra
  });
  await M.FoodDb.bulkCreate([
    eats(B.vikramMeals, 'vikram', 0, 'bld'), eats(booking(102), 'vikram', -1, 'bld', { breakfast_plate_issued: 1, lunch_plate_issued: 1 }),
    eats(booking(103), 'hetal', 0, 'ld'), eats(booking(104), 'hetal', 1, 'bld'), eats(booking(105), 'chirag', 0, 'bld', { spicy: 0, hightea: 'COFFEE' }),
    eats(booking(106), 'rohan', 0, 'bld'), eats(booking(107), 'rohan', 1, 'bld')
  ]);
  await M.BulkFoodBooking.bulkCreate([
    { bookingid: booking(121), cardno: p.rohan, date: day(1), guestCount: 25, breakfast: 25, lunch: 25, dinner: 0, department: 'Smilestones', updatedBy: 'smilesAdmin' },
    { bookingid: booking(122), cardno: p.rohan, date: day(0), guestCount: 10, breakfast: 0, lunch: 10, dinner: 10, department: 'RC', updatedBy: 'admin' }
  ]);
  await M.FoodPhysicalPlate.bulkCreate([{ date: day(-1), type: 'lunch', count: 42, updatedBy: 'admin' }]);

  await M.WifiDb.bulkCreate([
    ...Array.from({ length: 60 }, (_, i) => ({ password: `WIFI-${1000 + i}`, status: C.STATUS_ACTIVE, updatedBy: BY })),
    { password: 'WIFI-USED', status: C.STATUS_INACTIVE, cardno: p.vikram, roombookingid: B.vikramStay, updatedBy: BY }
  ]);
  await M.PermanentWifiCodes.bulkCreate([
    { cardno: p.rohan, username: 'Rohan laptop', status: C.STATUS_PENDING, requested_at: now },
    { cardno: p.mira, username: 'Mira phone', code: 'PERM-1', ssid: 'Aashray', status: C.STATUS_APPROVED, requested_at: daysAgo(30), reviewed_at: daysAgo(29), reviewed_by: 'admin' }
  ]);

  const work = (bookingid, department, detail, area, status) => ({ bookingid, requested_by: p.vikram, department, work_detail: detail, area_of_work: area, status, updatedBy: 'USER' });
  await M.MaintenanceDb.bulkCreate([
    work(B.electrical, 'Electrical', 'Fan is not working', 'Room 21A', C.STATUS_OPEN),
    work(B.housekeeping, 'Housekeeping', 'Please clean the room', 'Room 21A', C.STATUS_OPEN),
    work(B.maintenance, 'Maintenance', 'Tap is leaking', 'Room 21A', C.STATUS_INPROGRESS)
  ]);
  await M.SupportTickets.bulkCreate([{ issued_by: p.asha, service: 'Raj Sharan', issue: 'I could not change my dates' }]);
  await M.GateRecord.bulkCreate([
    { cardno: p.vikram, status: C.STATUS_ONPREM, updatedBy: 'gateAdmin' }, { cardno: p.rohan, status: C.STATUS_ONPREM, updatedBy: 'gateAdmin' },
    { cardno: p.mira, status: C.STATUS_ONPREM, updatedBy: 'gateAdmin' }
  ]);

  await M.CustomForm.bulkCreate([
    {
      id: 1, title: 'Volunteer Sign-up', description: 'Tell us how you can help', dept_name: 'Raj Sharan', slug: 'volunteer', status: 'active', createdBy: 'admin', authType: 'mobno',
      fields: [
        { id: 'f1', type: 'text', label: 'Full Name', required: true },
        { id: 'f2', type: 'radio', label: 'Which day?', required: true, options: ['Saturday', 'Sunday'] }
      ]
    }
  ]);
  await M.CustomFormResponse.bulkCreate([
    { form_id: 1, cardno: p.asha, email: 'asha@example.invalid', responses: { f1: PEOPLE.asha.name, f2: 'Saturday' } }
  ]);
  await SatshrutConfig.create({ id: 1, default_audio1_youtube_id: 'e2eAudio001', default_audio2_youtube_id: 'e2eAudio002' });
  await SatshrutSession.bulkCreate([
    { session_date: day(0), youtube_video_id: 'e2eVideo001', video_start_seconds: 0, video_end_seconds: 600, status: C.STATUS_ACTIVE },
    { session_date: day(1), youtube_video_id: 'e2eVideo002', video_start_seconds: 0, video_end_seconds: 600, status: C.STATUS_ACTIVE }
  ]);
  await ShortLink.bulkCreate([{ slug: 'wifi-help', target_url: 'https://example.invalid/wifi', type: 'wifi', createdBy: 'admin' }]);
  await M.Updates.bulkCreate(['ios', 'android'].map((os) => ({ os, version: '1.0.0', mandatory: false, releaseNotes: 'First version' })));
  await M.WaTemplate.bulkCreate([{ name: 'Welcome', text: 'Jai Sadguru Vandan, {{name}}' }]);
  await M.RazorpaySettlement.bulkCreate([{ id: 'setl_e2e1', amount: 2100, status: 'processed', fees: 42, tax: 8, utr: 'UTRE2E1', cerated_at: daysAgo(1) }]);
}

export async function emptyTables() {
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  for (const model of Object.values(sequelize.models)) await sequelize.query(`TRUNCATE TABLE \`${model.getTableName()}\``);
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
}
