// Regression test for the PR food WhatsApp rule (fixed in b90d3cf; no test caught it).
// Rule: no food-booking WhatsApp when the person the meals are FOR is a
// Permanent Resident (PR), whoever booked. Others still get it.
import { jest } from '@jest/globals';
import moment from 'moment';
import { sequelize } from '../../app.js';
import { CardDb } from '../../models/associations.js';
import { sendWhatsAppMessage } from '../../utils/sendWhatsAppMessage.js';
import { sendUnifiedWhatsApp } from '../../helpers/whatsapp.helper.js';

jest.mock('../../utils/sendWhatsAppMessage.js');
jest.mock('../../utils/sendMail.js');

const date = moment().add(20, 'days').format('YYYY-MM-DD');
const PR = 'FoodWa_PR';
const MEM = 'FoodWa_MEM';
const GST = 'FoodWa_GST';

const PHONES = { [PR]: 9800000101, [MEM]: 9800000102, [GST]: 9800000103 };

async function card(cardno, res_status) {
  await CardDb.destroy({ where: { cardno } });
  await CardDb.create({
    cardno,
    res_status,
    mobno: PHONES[cardno],
    issuedto: `${cardno} Name`,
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
}

const meals = (attendee, booker) => [
  { cardno: attendee, bookedBy: booker, date, breakfast: 1, lunch: 1, dinner: 1 }
];

async function sent(booker, attendee, passBookedFor = true) {
  sendWhatsAppMessage.mockReset();
  sendWhatsAppMessage.mockResolvedValue({ ok: true });
  await sendUnifiedWhatsApp(
    booker, [], [], [], [], [],
    passBookedFor && booker !== attendee ? attendee : null,
    meals(attendee, booker)
  );
  return sendWhatsAppMessage.mock.calls.length;
}

beforeAll(async () => {
  await card(PR, 'PR');
  await card(MEM, 'MUMUKSHU');
  await card(GST, 'GUEST');
});

test('P1 member books meals for a PR -> no WhatsApp', async () => {
  expect(await sent(MEM, PR)).toBe(0);
});

test('P2 member books meals for a PR, booked-for card not passed -> no WhatsApp', async () => {
  expect(await sent(MEM, PR, false)).toBe(0);
});

test('P3 PR books own meals -> no WhatsApp (unchanged)', async () => {
  expect(await sent(PR, PR)).toBe(0);
});

test('P4 PR books meals for a member -> WhatsApp still sent', async () => {
  expect(await sent(PR, MEM)).toBeGreaterThan(0);
});

test('P5 PR books meals for a guest -> WhatsApp still sent', async () => {
  expect(await sent(PR, GST)).toBeGreaterThan(0);
});

test('P6 member books own meals -> WhatsApp sent', async () => {
  expect(await sent(MEM, MEM)).toBeGreaterThan(0);
});

afterAll(async () => {
  await CardDb.destroy({ where: { cardno: [PR, MEM, GST] } });
  await sequelize.close();
});
