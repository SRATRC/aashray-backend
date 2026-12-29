# Checks for the backend

| Command | What it does | Time |
| --- | --- | --- |
| `npm run test:journeys` | Real bookings, payments, cancellations, jobs and messages against a private copy of the backend | 15 seconds |
| `npm run test:journeys -- travel` | Only the files with this word in their name | |
| `npm run test:database` | Runs the new migrations on the old database, and compares the result with the models | 30 seconds |
| `npm run test:apps` | Sends again what the member app asks, for this version and for older ones members still have | 1 minute |

GitHub runs all of them on every push to a pull request, and the staff panel's browser tests too. You need MySQL installed. Nothing reaches a real server: payments, WhatsApp, email and notifications are answered by stand-ins, and the people are made up (`world.mjs`).

## Writing a journey

Journeys are in `e2e/journeys`. One journey is one story: what people do through the API, then what must be true in the database and in the messages.

```js
journey('Asha books a stay, pays, and gets her messages', async ({ member, pay, db, sent, world, day }) => {
  const { body } = await member('POST', '/unified/booking', { … });
  await pay(body.data);
  assert.equal(await status('room_booking', id), 'pending checkin');
});
```

- `staff('roomAdmin')('PUT', '/admin/stay/checkin/1')` acts as staff. `later({ hours: 25 })` moves the clock, `sweep()` runs the job that cancels unpaid bookings.
- A fault nobody has fixed yet gets `{ known: 'what is wrong' }`. The journey then fails on the day it is fixed, so the note cannot be forgotten.
- A new staff address must be added to `access.json`, which says who may use what: `ACCESS=write npm run test:journeys -- access`.
