import moment from 'moment-timezone';
import Sequelize from 'sequelize';
import { BlockDates, UtsavDb } from '../models/associations.js';
import { RESEARCH_CENTRE, STATUS_ACTIVE, STATUS_WAITING } from '../config/constants.js';
import { isBlockFromUtsav } from '../controllers/helper.js';
import { getUtsavBookings } from './utsavBooking.helper.js';

// The coming periods without normal stays, for the calendar in the member app.
// Staff notes on a block stay private; only an Utsav's name is shown.
//   closed   - no stays
//   waitlist - stays wait for staff
//   utsav    - closed for the Utsav; `attending` says if this member has a place on it
export async function getClosedPeriods(cardno) {
  const today = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
  const blocks = await BlockDates.findAll({
    where: { status: STATUS_ACTIVE, checkout: { [Sequelize.Op.gte]: today } },
    order: [['checkin', 'ASC']]
  });
  if (!blocks.length) return [];

  const firstDay = blocks[0].checkin;
  const lastDay = blocks.reduce((max, b) => (b.checkout > max ? b.checkout : max), today);
  const utsavs = await UtsavDb.findAll({
    where: {
      location: RESEARCH_CENTRE,
      start_date: { [Sequelize.Op.lte]: lastDay },
      end_date: {
        [Sequelize.Op.gte]: moment(firstDay).subtract(1, 'day').format('YYYY-MM-DD')
      }
    }
  });
  const attended = (await getUtsavBookings([cardno], firstDay, lastDay))
    .filter((b) => b.status !== STATUS_WAITING)
    .map((b) => b.utsavid);

  return blocks.map((block) => {
    const { checkin: from, checkout: to } = block;
    const utsav = utsavs.find((u) => isBlockFromUtsav(block, [u]));
    if (utsav) {
      return { from, to, kind: 'utsav', name: utsav.name, attending: attended.includes(utsav.id) };
    }
    return { from, to, kind: block.allow_waitlist ? 'waitlist' : 'closed' };
  });
}
