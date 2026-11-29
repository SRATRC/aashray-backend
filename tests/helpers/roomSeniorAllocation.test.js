import { isSeniorCitizen } from '../../helpers/roomBooking.helper.js';

describe('Room Allocation - Senior Citizen Detection and Logic', () => {
  const DOB = '1966-12-10';
  const DAY_BEFORE_60TH_BIRTHDAY = '2026-12-09';
  const SIXTIETH_BIRTHDAY = '2026-12-10';

  test('isSeniorCitizen: age is measured on the check-in date', () => {
    expect(isSeniorCitizen(DOB, DAY_BEFORE_60TH_BIRTHDAY)).toBe(false);
    expect(isSeniorCitizen(DOB, SIXTIETH_BIRTHDAY)).toBe(true);
  });

  test('isSeniorCitizen: null, empty or invalid DOB returns false (treated as non-senior for SCM/SCF)', () => {
    expect(isSeniorCitizen(null)).toBe(false);
    expect(isSeniorCitizen(undefined)).toBe(false);
    expect(isSeniorCitizen('')).toBe(false);
    expect(isSeniorCitizen('invalid-date')).toBe(false);
  });
});
