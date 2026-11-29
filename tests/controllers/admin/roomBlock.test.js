import request from 'supertest';
import moment from 'moment';
import jwt from 'jsonwebtoken';
import { app, sequelize } from '../../../app.js';
import {
  RoomBlock,
  RoomBooking,
  RoomDb,
  CardDb,
  Transactions,
  AdminUsers,
  AdminRoles,
  Roles
} from '../../../models/associations.js';
import {
  STATUS_ACTIVE,
  STATUS_OFFPREM,
  ROLE_ROOM_ADMIN,
  ROOM_STATUS_AVAILABLE
} from '../../../config/constants.js';
import RoomFactory from '../../factories/roomFactory.js';

jest.mock('../../../utils/sendMail.js');

const fmt = (m) => m.format('YYYY-MM-DD');
const day = (n) => fmt(moment().add(n, 'day'));

let ADMIN_AUTH;
const GUEST_CARD = 'BLOCK_GUEST';
const MOVER_CARD = 'BLOCK_MOVER';

const room = (roomno) => ({
  roomno,
  roomtype: 'ac',
  gender: 'M',
  roomstatus: ROOM_STATUS_AVAILABLE,
  updatedBy: 'admin'
});

function stayFor(cardno, roomno, checkin, checkout) {
  return RoomBooking.create({
    bookingid: `block-test-${cardno}-${checkin}`,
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

async function offeredRoomsFor(booking) {
  const res = await request(app)
    .get(`/api/v1/admin/stay/available_rooms/${booking.bookingid}`)
    .set(ADMIN_AUTH);
  expect(res.status).toBe(200);
  return res.body.data.map((r) => r.roomno);
}

function moveTo(booking, roomno) {
  return request(app)
    .put('/api/v1/admin/stay/update_room_booking')
    .set(ADMIN_AUTH)
    .send({ bookingid: booking.bookingid, roomno });
}

function blockRooms(body) {
  return request(app).post('/api/v1/admin/stay/room_block/bulk').set(ADMIN_AUTH).send(body);
}

describe('Admin Room & Bed Maintenance Blocking (/api/v1/admin/stay/room_block)', () => {
  beforeAll(async () => {
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
    await RoomBlock.truncate();
    await RoomDb.truncate();
    await CardDb.destroy({ where: { cardno: [GUEST_CARD, MOVER_CARD] } });
    await AdminRoles.truncate();
    await AdminUsers.truncate();
    await Roles.truncate();
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');

    await RoomDb.bulkCreate([room('51A'), room('51B'), room('52A')]);
    await RoomFactory.createRoomFor1DayVisit();

    const card = (cardno, mobno) => ({
      cardno,
      issuedto: `Guest ${cardno}`,
      gender: 'M',
      mobno,
      res_status: 'GUEST',
      status: STATUS_OFFPREM,
      dob: '1995-05-05',
      updatedBy: 'test'
    });
    await CardDb.bulkCreate([card(GUEST_CARD, '9999922001'), card(MOVER_CARD, '9999922002')]);

    const role = await Roles.create({
      name: ROLE_ROOM_ADMIN,
      status: STATUS_ACTIVE,
      updatedBy: 'test'
    });
    const adminUser = await AdminUsers.create({
      username: 'test_block_admin',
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
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
    await RoomBlock.truncate();
    await RoomBooking.truncate();
    await Transactions.truncate();
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
    await RoomDb.update({ roomstatus: ROOM_STATUS_AVAILABLE }, { where: {} });
  });

  afterAll(async () => {
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
    await RoomBlock.truncate();
    await RoomBooking.truncate();
    await Transactions.truncate();
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
    await CardDb.destroy({ where: { cardno: [GUEST_CARD, MOVER_CARD] } });
  });

  it('a dated block keeps the room out of bookings and room changes for those dates', async () => {
    const res = await request(app)
      .post('/api/v1/admin/stay/room_block')
      .set(ADMIN_AUTH)
      .send({ roomno: '51A', start_date: day(1), end_date: day(5), reason: 'Plumbing', blockAllBeds: false });
    expect(res.status).toBe(200);

    const bulk = await request(app)
      .post('/api/v1/admin/stay/bulk_book')
      .set(ADMIN_AUTH)
      .send({ checkin_date: day(2), checkout_date: day(4), bookings: [{ cardno: GUEST_CARD, room_type: 'ac' }] });
    expect(bulk.status).toBe(201);
    expect(bulk.body.data[0].roomno).not.toBe('51A');

    const booking = await stayFor(MOVER_CARD, '52A', day(2), day(4));
    expect(await offeredRoomsFor(booking)).not.toContain('51A');
    expect((await moveTo(booking, '51A')).status).toBe(409);
  });

  it('cancelling a block via DELETE offers the room again in room changes', async () => {
    const created = await request(app)
      .post('/api/v1/admin/stay/room_block')
      .set(ADMIN_AUTH)
      .send({ roomno: '51A', start_date: day(0), end_date: null, reason: 'Repair', blockAllBeds: false });
    expect(created.status).toBe(200);

    const booking = await stayFor(MOVER_CARD, '52A', day(1), day(3));
    expect(await offeredRoomsFor(booking)).not.toContain('51A');

    const res = await request(app)
      .delete(`/api/v1/admin/stay/room_block/${created.body.data[0].id}?allBeds=false`)
      .set(ADMIN_AUTH);
    expect(res.status).toBe(200);
    expect(await offeredRoomsFor(booking)).toContain('51A');
  });

  it('bulk cancel ends current blocks and keeps future ones', async () => {
    const roomnos = ['51A', '51B'];
    expect((await blockRooms({ roomnos, start_date: day(0), end_date: day(1), reason: 'Painting' })).status).toBe(200);
    expect((await blockRooms({ roomnos, start_date: day(10), end_date: day(12), reason: 'Painting' })).status).toBe(200);

    const res = await request(app)
      .post('/api/v1/admin/stay/room_block/bulk_cancel')
      .set(ADMIN_AUTH)
      .send({ roomnos });
    expect(res.status).toBe(200);

    const current = await stayFor(MOVER_CARD, '52A', day(0), day(1));
    expect(await offeredRoomsFor(current)).toEqual(expect.arrayContaining(roomnos));

    const future = await stayFor(GUEST_CARD, '52A', day(10), day(12));
    expect(await offeredRoomsFor(future)).not.toContain('51A');
    expect((await moveTo(future, '51A')).status).toBe(409);
  });
});
