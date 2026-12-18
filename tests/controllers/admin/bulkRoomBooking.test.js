import request from 'supertest';
import moment from 'moment';
import jwt from 'jsonwebtoken';
import { app, sequelize } from '../../../app.js';
import {
  RoomBooking,
  RoomDb,
  CardDb,
  Transactions,
  RoomAllocationPriority,
  AdminUsers,
  AdminRoles,
  Roles
} from '../../../models/associations.js';
import {
  STATUS_ACTIVE,
  STATUS_OFFPREM,
  STATUS_CASH_PENDING,
  ROLE_ROOM_ADMIN,
  ROLLING_WINDOW_NIGHT_LIMIT
} from '../../../config/constants.js';
import RoomFactory from '../../factories/roomFactory.js';

jest.mock('../../../utils/sendMail.js');

const fmt = (m) => m.format('YYYY-MM-DD');

let ADMIN_AUTH;
const SENIOR_CARD = 'BULK_SENIOR';
const YOUNG_CARD = 'BULK_YOUNG';
const NO_DOB_CARD = 'BULK_NO_DOB';
const OCCUPIER_CARD = 'BULK_OCCUPIER';
const ALL_CARDS = [SENIOR_CARD, YOUNG_CARD, NO_DOB_CARD, OCCUPIER_CARD];
const SENIOR_DOB = '1960-01-01';
const YOUNG_DOB = '1995-05-05';

const CHECKIN = fmt(moment().add(2, 'day'));
const CHECKOUT = fmt(moment().add(4, 'day'));

const room = (roomno, gender, roomtype = 'ac') => ({
  roomno,
  roomtype,
  gender,
  roomstatus: 'available',
  updatedBy: 'admin'
});

const DEFAULT_ROOMS = [
  room('1A', 'M'),
  room('2A', 'M'),
  room('3A', 'M', 'nac'),
  room('1B', 'F'),
  room('2B', 'F')
];

async function seedRooms(rooms) {
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  await RoomDb.truncate();
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
  await RoomDb.bulkCreate(rooms);
  await RoomFactory.createRoomFor1DayVisit();
}

async function clearBookings() {
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  await RoomBooking.truncate();
  await Transactions.truncate();
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
}

function occupy(roomno, cardno = OCCUPIER_CARD, checkin = CHECKIN, checkout = CHECKOUT) {
  return RoomBooking.create({
    bookingid: `occupied-${roomno}-${cardno}`,
    cardno,
    checkin,
    checkout,
    nights: moment(checkout).diff(moment(checkin), 'days'),
    roomtype: 'ac',
    roomno,
    gender: 'M',
    status: 'pending checkin'
  });
}

function bulkBook(cardnos, { floor_pref, checkin = CHECKIN, checkout = CHECKOUT, room_type = 'ac' } = {}) {
  return request(app)
    .post('/api/v1/admin/stay/bulk_book')
    .set(ADMIN_AUTH)
    .send({
      checkin_date: checkin,
      checkout_date: checkout,
      ...(floor_pref && { floor_pref }),
      bookings: cardnos.map((cardno) => ({ cardno, room_type }))
    });
}

describe('Admin Bulk Room Booking (/api/v1/admin/stay/bulk_book)', () => {
  beforeAll(async () => {
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
    await CardDb.destroy({ where: { cardno: ALL_CARDS } });
    await AdminRoles.truncate();
    await AdminUsers.truncate();
    await Roles.truncate();
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');

    const card = (cardno, mobno, dob) => ({
      cardno,
      issuedto: `Guest ${cardno}`,
      gender: 'M',
      mobno,
      res_status: 'GUEST',
      status: STATUS_OFFPREM,
      dob,
      updatedBy: 'test'
    });
    await CardDb.bulkCreate([
      card(SENIOR_CARD, '9999900001', SENIOR_DOB),
      card(YOUNG_CARD, '9999900002', YOUNG_DOB),
      card(NO_DOB_CARD, '9999900003', null),
      card(OCCUPIER_CARD, '9999900004', YOUNG_DOB)
    ]);

    const role = await Roles.create({
      name: ROLE_ROOM_ADMIN,
      status: STATUS_ACTIVE,
      updatedBy: 'test'
    });
    const adminUser = await AdminUsers.create({
      username: 'test_bulk_admin',
      password: 'x',
      status: STATUS_ACTIVE
    });
    await AdminRoles.create({
      user_id: adminUser.id,
      role_name: role.name,
      status: STATUS_ACTIVE,
      updatedBy: 'test'
    });
    const token = jwt.sign(
      { user: { id: adminUser.id, username: adminUser.username } },
      process.env.SECRET
    );
    ADMIN_AUTH = { Authorization: `Bearer ${token}` };
  });

  beforeEach(async () => {
    await clearBookings();
    await RoomAllocationPriority.truncate();
    await seedRooms(DEFAULT_ROOMS);
  });

  afterAll(async () => {
    await clearBookings();
    await RoomAllocationPriority.truncate();
    await CardDb.destroy({ where: { cardno: ALL_CARDS } });
  });

  it('books multiple guests with distinct rooms, all as cash pending', async () => {
    const res = await bulkBook([SENIOR_CARD, YOUNG_CARD]);

    expect(res.status).toBe(201);
    expect(res.body.data).toHaveLength(2);
    const [room1, room2] = res.body.data.map((r) => r.roomno);
    expect(room1).toBeTruthy();
    expect(room2).toBeTruthy();
    expect(room1).not.toBe(room2);
    expect(res.body.data.map((r) => r.status)).toEqual(['booked', 'booked']);

    const txns = await Transactions.findAll({ where: { cardno: [SENIOR_CARD, YOUNG_CARD] } });
    expect(new Set(txns.map((t) => t.cardno))).toEqual(new Set([SENIOR_CARD, YOUNG_CARD]));
    expect(txns.every((t) => t.status === STATUS_CASH_PENDING)).toBe(true);
  });

  it('books nobody when one guest already has a booking for the dates', async () => {
    await occupy('2A', SENIOR_CARD);

    const res = await bulkBook([YOUNG_CARD, SENIOR_CARD]);

    expect(res.status).toBe(400);
    expect(await RoomBooking.count({ where: { cardno: YOUNG_CARD } })).toBe(0);
    expect(await Transactions.count({ where: { cardno: YOUNG_CARD } })).toBe(0);
  });

  it('books a stay over the rolling night limit and carries a warning', async () => {
    const checkin = moment().add(10, 'day');
    const checkout = checkin.clone().add(ROLLING_WINDOW_NIGHT_LIMIT + 2, 'day');

    const res = await bulkBook([YOUNG_CARD], { checkin: fmt(checkin), checkout: fmt(checkout) });

    expect(res.status).toBe(201);
    expect(res.body.data[0].status).toBe('booked');
    expect(res.body.data[0].warning).toBeDefined();
  });

  describe('room fill order', () => {
    it('a ground ask from an under-60 or no-DOB guest gets an M ground room, never SCM', async () => {
      for (const cardno of [YOUNG_CARD, NO_DOB_CARD]) {
        await clearBookings();
        await seedRooms([room('1A', 'SCM'), room('2A', 'M'), room('20A', 'M')]);

        const groundFree = await bulkBook([cardno], { floor_pref: 'ground' });
        expect(groundFree.status).toBe(201);
        expect(groundFree.body.data[0].roomno).toBe('2A');

        await clearBookings();
        await occupy('2A');
        const groundTaken = await bulkBook([cardno], { floor_pref: 'ground' });
        expect(groundTaken.status).toBe(201);
        expect(groundTaken.body.data[0].roomno).toBe('20A');
      }
    });

    it('follows the saved zone order for a guest with no ask', async () => {
      await seedRooms([room('1A', 'M'), room('20A', 'M'), room('37A', 'M'), room('50A', 'M')]);

      const standard = await bulkBook([YOUNG_CARD]);
      expect(standard.status).toBe(201);
      expect(standard.body.data[0].roomno).toBe('1A');

      const saved = await request(app)
        .put('/api/v1/admin/stay/allocation_priority')
        .set(ADMIN_AUTH)
        .send({ month: '', priority_order: 'NAG_1st,NAG_2nd,OAG_1st,OAG_2nd' });
      expect(saved.status).toBe(200);

      await clearBookings();
      const nagFirst = await bulkBook([YOUNG_CARD]);
      expect(nagFirst.status).toBe(201);
      expect(nagFirst.body.data[0].roomno).toBe('37A');
    });

    it('a ground ask takes any ground room before an upper room, and falls back to upper', async () => {
      await seedRooms([room('1A', 'M'), room('20A', 'M'), room('37A', 'M')]);
      await occupy('1A');

      const otherGround = await bulkBook([YOUNG_CARD], { floor_pref: 'ground' });
      expect(otherGround.status).toBe(201);
      expect(otherGround.body.data[0].roomno).toBe('37A');

      await clearBookings();
      await occupy('1A');
      await occupy('37A');
      const upper = await bulkBook([YOUNG_CARD], { floor_pref: 'ground' });
      expect(upper.status).toBe(201);
      expect(upper.body.data[0].roomno).toBe('20A');
    });

    it('a 60+ guest with no ask gets the SC ground room first', async () => {
      await seedRooms([room('1A', 'M'), room('20A', 'SCM'), room('37A', 'SCM')]);

      const res = await bulkBook([SENIOR_CARD]);

      expect(res.status).toBe(201);
      expect(res.body.data[0].roomno).toBe('37A');
    });
  });

  it('available_rooms endpoint: offers SCM and M for seniors, and only M for under-60 and no-DOB guests', async () => {
    await RoomDb.create(room('99A', 'SCM'));

    const roomGendersFor = async (cardno, roomno) => {
      const booking = await occupy(roomno, cardno, fmt(moment().add(1, 'day')), fmt(moment().add(3, 'day')));
      const res = await request(app)
        .get(`/api/v1/admin/stay/available_rooms/${booking.bookingid}`)
        .set(ADMIN_AUTH);
      expect(res.status).toBe(200);
      return res.body.data.map((r) => r.gender);
    };

    const seniorGenders = await roomGendersFor(SENIOR_CARD, '1A');
    expect(seniorGenders).toContain('SCM');
    expect(seniorGenders).toContain('M');

    for (const cardno of [YOUNG_CARD, NO_DOB_CARD]) {
      const genders = await roomGendersFor(cardno, '2A');
      expect(genders).not.toContain('SCM');
      expect(genders).toContain('M');
    }
  });
});
