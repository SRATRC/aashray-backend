// Regression test for the waiting-list meal wipe (fixed in 87308c2; no test caught it).
// Rule: cancelling an Utsav booking that never held a seat (waiting list) must
// not clear meals the member booked on their own. Cancelling one that held a
// seat must still clear the package-date meals (guards against over-fixing).
import request from 'supertest';
import moment from 'moment';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { Op } from 'sequelize';
import { app, sequelize } from '../../app.js';
import {
  AdminRoles,
  AdminUsers,
  CardDb,
  FoodDb,
  UtsavBooking,
  UtsavDb,
  UtsavPackagesDb
} from '../../models/associations.js';

jest.mock('../../utils/sendMail.js');
jest.mock('../../utils/sendWhatsAppMessage.js');

// A card only this file uses, so no other suite's cleanup deletes these rows by
// cardno. Whole-table truncates in other suites (FoodDb, AdminRoles) can still race
// with these tests when jest runs files in parallel.
const MEMBER = 'CancelMeals_1';
let insertedRole = false;

const day = (n) => moment().add(n, 'days').format('YYYY-MM-DD');
let adminToken;
let adminId;
let offset = 70;
const created = { utsavs: [], bookings: [] };

async function setup(status) {
  offset += 10;
  const utsav = await UtsavDb.create({
    name: `Cancel Meals Test Utsav ${offset}`,
    start_date: day(offset),
    end_date: day(offset + 2),
    month: moment().add(offset, 'days').month(),
    total_seats: 400,
    available_seats: 100,
    location: 'Research Centre',
    status: 'open'
  });
  const pkg = await UtsavPackagesDb.create({
    utsavid: utsav.id,
    name: 'Full',
    start_date: day(offset),
    end_date: day(offset + 2),
    amount: 1000,
    updatedBy: 'test'
  });
  created.utsavs.push(utsav.id);
  const bookingid = uuidv4();
  created.bookings.push(bookingid);
  await UtsavBooking.create({
    bookingid,
    cardno: MEMBER,
    utsavid: utsav.id,
    packageid: pkg.id,
    arrival: 'self',
    status,
    updatedBy: 'test'
  });
  // The member's meals on the package days (own, or utsav-issued if seated).
  for (const d of [day(offset), day(offset + 1)]) {
    await FoodDb.create({
      id: uuidv4(),
      cardno: MEMBER,
      bookedBy: MEMBER,
      date: d,
      breakfast: 1,
      lunch: 1,
      dinner: 1,
      spicy: 0,
      hightea: 'NONE',
      updatedBy: 'test'
    });
  }
  return { utsav, bookingid };
}

async function mealsLeft() {
  const rows = await FoodDb.findAll({
    where: { cardno: MEMBER, date: [day(offset), day(offset + 1)] }
  });
  return rows.reduce((s, r) => s + r.breakfast + r.lunch + r.dinner, 0);
}

beforeAll(async () => {
  await CardDb.destroy({ where: { cardno: MEMBER } });
  await CardDb.create({
    cardno: MEMBER,
    res_status: 'MUMUKSHU',
    mobno: 9800000201,
    issuedto: 'Cancel Meals Member',
    gender: 'M',
    dob: '1980-01-01',
    email: 'test@example.com',
    idType: 'AADHAR',
    idNo: '123456789012',
    address: 'x',
    country: 'India',
    state: 'Maharashtra',
    city: 'Pune',
    pin: '411001',
    centre: 'Pune',
    status: 'offprem',
    updatedBy: 'test'
  });
  const admin = await AdminUsers.create({
    username: `cancel_meals_admin_${Date.now()}`,
    password: 'x',
    status: 'active',
    updatedBy: 'test'
  });
  const [existing] = await sequelize.query("SELECT name FROM roles WHERE name = 'superAdmin'");
  if (!existing.length) {
    await sequelize.query(
      "INSERT INTO roles (name, status, updatedBy, createdAt, updatedAt) VALUES ('superAdmin', 'active', 'test', NOW(), NOW())"
    );
    insertedRole = true;
  }
  adminId = admin.id;
  await AdminRoles.create({
    user_id: admin.id,
    role_name: 'superAdmin',
    status: 'active',
    updatedBy: 'test'
  });
  adminToken = jwt.sign(
    { user: { id: admin.id, username: admin.username } },
    process.env.SECRET
  );
});

beforeEach(async () => {
  await FoodDb.destroy({ where: { cardno: MEMBER } });
});

describe('member app cancel', () => {
  test('M1 waiting-list cancel keeps own meals', async () => {
    const { bookingid } = await setup('waiting');
    const res = await request(app)
      .delete('/api/v1/utsav/booking')
      .send({ cardno: MEMBER, bookingid });
    expect(res.status).toBe(200);
    expect(await mealsLeft()).toBe(6);
  });

  test('M2 confirmed cancel still clears package meals', async () => {
    const { bookingid } = await setup('confirmed');
    const res = await request(app)
      .delete('/api/v1/utsav/booking')
      .send({ cardno: MEMBER, bookingid });
    expect(res.status).toBe(200);
    expect(await mealsLeft()).toBe(0);
  });
});

describe('staff panel cancel', () => {
  test('A1 admin-cancel of waiting booking keeps own meals', async () => {
    const { utsav, bookingid } = await setup('waiting');
    const res = await request(app)
      .put('/api/v1/admin/utsav/status')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ utsav_id: utsav.id, bookingid, status: 'admin cancelled' });
    expect(res.status).toBe(200);
    expect(await mealsLeft()).toBe(6);
  });

  test('A2 admin-cancel of confirmed booking clears package meals', async () => {
    const { utsav, bookingid } = await setup('confirmed');
    const res = await request(app)
      .put('/api/v1/admin/utsav/status')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ utsav_id: utsav.id, bookingid, status: 'admin cancelled' });
    expect(res.status).toBe(200);
    expect(await mealsLeft()).toBe(0);
  });
});

afterAll(async () => {
  await FoodDb.destroy({ where: { cardno: MEMBER } });
  // Other suites empty the Utsav tables with FK checks off, so old bookings can
  // point at the ids our new Utsav and package reused. Clear those too.
  const packageIds = (
    await UtsavPackagesDb.findAll({ where: { utsavid: created.utsavs }, attributes: ['id'] })
  ).map((p) => p.id);
  await UtsavBooking.destroy({
    where: {
      [Op.or]: [
        { bookingid: created.bookings },
        { utsavid: created.utsavs },
        { packageid: packageIds }
      ]
    }
  });
  await UtsavPackagesDb.destroy({ where: { utsavid: created.utsavs } });
  await UtsavDb.destroy({ where: { id: created.utsavs } });
  await AdminRoles.destroy({ where: { user_id: adminId } });
  await AdminUsers.destroy({ where: { id: adminId } });
  if (insertedRole) await sequelize.query("DELETE FROM roles WHERE name = 'superAdmin'");
  await CardDb.destroy({ where: { cardno: MEMBER } });
  await new Promise((r) => setTimeout(r, 1500));
  await sequelize.close();
});
