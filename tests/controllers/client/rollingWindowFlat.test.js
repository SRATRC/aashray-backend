import request from 'supertest';
import moment from 'moment';
import { app, sequelize } from '../../../app.js';
import { FlatBooking, FlatDb, RoomBooking } from '../../../models/associations.js';
import { STATUS_WAITING } from '../../../config/constants.js';
import { MUMUKSHU_1 } from '../../testConstants.js';
import FlatFactory from '../../factories/flatFactory.js';

jest.mock('../../../utils/sendMail.js');

const fmt = (m) => m.format('YYYY-MM-DD');

const flatBookingJson = (checkin, checkout) => ({
  booking_type: 'flat',
  details: {
    checkin_date: checkin,
    checkout_date: checkout,
    mumukshus: [MUMUKSHU_1]
  }
});

describe('Flat rolling-window cap (client, non-resident)', () => {
  beforeAll(async () => {
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 0');
    await FlatBooking.truncate();
    await FlatDb.truncate();
    await sequelize.query('SET FOREIGN_KEY_CHECKS = 1');
    await FlatFactory.create(MUMUKSHU_1, 101); // MUMUKSHU_1 is a non-resident who owns a flat
  });

  beforeEach(async () => {
    await FlatBooking.truncate();
    // A room on the same nights blocks a flat booking, so clear other suites' rooms.
    await RoomBooking.destroy({ where: {} });
  });

  it('forces a non-resident flat stay over 9 nights to waiting with no charge', async () => {
    const checkin = fmt(moment().add(1, 'day'));
    const checkout = fmt(moment().add(12, 'day')); // 11 nights

    const res = await request(app)
      .post('/api/v1/mumukshu/booking')
      .send({ cardno: MUMUKSHU_1, primary_booking: flatBookingJson(checkin, checkout) });

    expect(res.status).toBe(200);
    const bookings = await FlatBooking.findAll({ where: { cardno: MUMUKSHU_1 } });
    expect(bookings.length).toBeGreaterThan(0);
    expect(bookings.every((b) => b.status === STATUS_WAITING)).toBe(true);
  });
});
