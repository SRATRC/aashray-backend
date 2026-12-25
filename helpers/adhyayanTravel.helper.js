import moment from 'moment';
import { RESEARCH_CENTRE } from '../config/constants.js';

// Members often arrive days before a session and leave days after it.
export const ADHYAYAN_MATCH_WINDOW_DAYS = 14;

/**
 * The traveller's session closest to this trip, within the window.
 * To the Research Centre: closest start date, unless the session is already over.
 * From the Research Centre: closest end date, unless the session has not started.
 * @returns {{name, start_date, end_date} | null}
 */
export function matchAdhyayanForLeg({ date, drop_point }, sessions) {
  const travel = moment(date);
  const isArrival = drop_point === RESEARCH_CENTRE;
  let best = null;
  let bestGap = ADHYAYAN_MATCH_WINDOW_DAYS + 1;

  for (const { name, start_date, end_date } of sessions) {
    if (isArrival ? travel.isAfter(end_date) : travel.isBefore(start_date)) continue;
    const gap = Math.abs(travel.diff(isArrival ? start_date : end_date, 'days'));
    if (gap < bestGap) {
      bestGap = gap;
      best = { name, start_date, end_date };
    }
  }
  return best;
}
