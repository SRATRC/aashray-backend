import { TODAY as INDIAN_TODAY } from '../testConstants.js';

const TODAY = new Date(`${INDIAN_TODAY}T12:00:00Z`);
export function nDaysFromToday(days) {
  return addDays(TODAY, days);
}

export function addDays(date, days) {
  const newDate = new Date(date);
  newDate.setDate(date.getDate() + days);
  return newDate;
}
