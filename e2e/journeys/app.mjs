// The requests the member app sends, and short ways to read what a member received.
// Bodies follow the app's src/utils/preparingRequestBody.js.

export const RC = 'Research Centre';

/** A booking made in the app: one main part, then optional extras. */
export const booking = (who, primary_booking, ...addons) => ({
  cardno: who.cardno, primary_booking, ...(addons.length && { addons })
});

export const stay = (day, people, from, to, { roomType = 'nac', floorType } = {}) => ({
  booking_type: 'room',
  details: {
    checkin_date: day(from), checkout_date: day(to),
    mumukshuGroup: [{ mumukshus: [people].flat().map((p) => p.cardno), roomType, ...(floorType && { floorType }) }]
  }
});

export const meals = (day, people, from, to = from, which = ['breakfast', 'lunch', 'dinner']) => ({
  booking_type: 'food',
  details: {
    start_date: day(from), end_date: day(to),
    mumukshuGroup: [{ mumukshus: [people].flat().map((p) => p.cardno), meals: which, spicy: 1, high_tea: 'TEA' }]
  }
});

export const trip = (day, people, date, pickup, drop, more = {}) => ({
  booking_type: 'travel',
  details: {
    date: day(date),
    mumukshuGroup: [{
      mumukshus: [people].flat().map((p) => p.cardno), pickup_point: pickup, drop_point: drop,
      luggage: '1 Suitcase', type: 'regular', leaving_post_adhyayan: 0, ...more
    }]
  }
});

export const adhyayan = (event, ...people) => ({
  booking_type: 'adhyayan', details: { shibir_ids: [event.id], mumukshus: people.map((p) => p.cardno) }
});

export const utsav = (event, pack, ...people) => ({
  booking_type: 'utsav',
  details: {
    utsavid: event.id,
    mumukshus: people.map((p) => ({ cardno: p.cardno, packageid: pack.id, arrival: 'self', volunteer: 'none', carno: '', other: '' }))
  }
});

/** Dates as WhatsApp and the emails write them. */
export const dmy = (date) => date.split('-').reverse().join('-');

/** The WhatsApp messages one person received. */
export const whatsappTo = (s, who) => s.whatsapp.filter((m) => m.to.endsWith(who.phone));
/** The emails one person received. */
export const mailTo = (s, address) => s.email.filter((m) => m.to?.includes(address));
export const emailOf = (world, who) => `${Object.keys(world.people).find((k) => world.people[k].cardno === who.cardno)}@example.invalid`;
/** A message naming every one of these words, sent to this person. */
export const told = (s, who, ...words) => whatsappTo(s, who).some((m) => words.every((w) => m.text.map(String).some((t) => t.includes(String(w)))));
