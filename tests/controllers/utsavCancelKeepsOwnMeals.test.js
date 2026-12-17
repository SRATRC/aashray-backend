// Regression test for the waiting-list meal wipe (fixed in 87308c2; no test caught it).
// Rule: cancelling an Utsav booking that never held a seat (waiting list) must
// not clear meals the member booked on their own. Cancelling one that held a
// seat must still clear the package-date meals (guards against over-fixing).
import request from 'supertest';
import moment from 'moment';
import jwt from 'jsonwebtoken';
import { v4 as uuidv4 } from 'uuid';
import { app, sequelize } from '../../app.js';
import {
  AdminRoles,
  AdminUsers,
  FoodDb,
  UtsavBooking,
  UtsavDb,
  UtsavPackagesDb
} from '../../models/associations.js';
import { MUMUKSHU_1 } from '../testConstants.js';

jest.mock('../../utils/sendMail.js');
jest.mock('../../utils/sendWhatsAppMessage.js');

const day = (n) => moment().add(n, 'days').format('YYYY-MM-DD');
let adminToken;
let offset = 70;

async function setup(status) {
  offset += 10;
  const utsav = await UtsavDb.create({
    name: `Probe Utsav ${offset}`,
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
    updatedBy: 'probe'
  });
  const bookingid = uuidv4();
  await UtsavBooking.create({
    bookingid,
    cardno: MUMUKSHU_1,
    utsavid: utsav.id,
    packageid: pkg.id,
    arrival: 'self',
    status,
    updatedBy: 'probe'
  });
  // The member's meals on the package days (own, or utsav-issued if seated).
  for (const d of [day(offset), day(offset + 1)]) {
    await FoodDb.create({
      id: uuidv4(),
      cardno: MUMUKSHU_1,
      bookedBy: MUMUKSHU_1,
      date: d,
      breakfast: 1,
      lunch: 1,
      dinner: 1,
      spicy: 0,
      hightea: 'NONE',
      updatedBy: 'probe'
    });
  }
  return { utsav, bookingid };
}

async function mealsLeft() {
  const rows = await FoodDb.findAll({
    where: { cardno: MUMUKSHU_1, date: [day(offset), day(offset + 1)] }
  });
  return rows.reduce((s, r) => s + r.breakfast + r.lunch + r.dinner, 0);
}

beforeAll(async () => {
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
  await FoodDb.truncate();
  await UtsavBooking.truncate();
  await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
  const admin = await AdminUsers.create({
    username: `probe_admin_${Date.now()}`,
    password: 'x',
    status: 'active',
    updatedBy: 'probe'
  });
  await sequelize.query(
    "INSERT IGNORE INTO roles (name, status, updatedBy, createdAt, updatedAt) VALUES ('superAdmin', 'active', 'probe', NOW(), NOW())"
  );
  await AdminRoles.create({
    user_id: admin.id,
    role_name: 'superAdmin',
    status: 'active',
    updatedBy: 'probe'
  });
  adminToken = jwt.sign(
    { user: { id: admin.id, username: admin.username } },
    process.env.SECRET
  );
});

beforeEach(async () => {
  await FoodDb.destroy({ where: { cardno: MUMUKSHU_1 } });
});

describe('member app cancel', () => {
  test('M1 waiting-list cancel keeps own meals', async () => {
    const { bookingid } = await setup('waiting');
    const res = await request(app)
      .delete('/api/v1/utsav/booking')
      .send({ cardno: MUMUKSHU_1, bookingid });
    expect(res.status).toBe(200);
    expect(await mealsLeft()).toBe(6);
  });

  test('M2 confirmed cancel still clears package meals', async () => {
    const { bookingid } = await setup('confirmed');
    const res = await request(app)
      .delete('/api/v1/utsav/booking')
      .send({ cardno: MUMUKSHU_1, bookingid });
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
  await new Promise((r) => setTimeout(r, 1500));
  await sequelize.close();
});
