# Why the backend works this way

Only the reasons and traps that the code does not explain. For how the product behaves, see [aashray-docs](https://github.com/SRATRC/aashray-docs/tree/main/docs/business-logic).

## Payments and credits

- **The 24-hour auto-cancel covers members registered in India only.** Other members usually pay cash on arrival, so the same limit would cancel real bookings. Their unpaid bookings hold the seat or room until staff act.
- **Cancelling unpaid bookings whose check-in date has passed is switched off in `cron.js`.** It would also catch cash payers.
- **There are no bank refunds.** Policy is credit on the member's card, or nothing.
- **Flat credit is stored under `room`.** Room and flat credit are interchangeable on purpose. Every other type stays separate.
- **A late checkout fee has a booking ID that matches no booking.** Joins from transactions to bookings miss it. Find it by `amt_type`.
- **A booking ID shorter than 36 characters means the record came from DataChef, the system before Aashray.** Those payments were made outside Razorpay, so a member cancellation gives no credit. Never create short booking IDs.

## Rooms

- **`gender` on rooms and room bookings is floor preference plus gender.** `SCM` is a man who needs the `SC` rooms. Do not compare it with only `M` or `F`.
- **Rooms named `WL…` are placeholders.** Every room search must exclude them.
- **A one-night stay on the edge of an Utsav goes to the waiting list.** Otherwise short stays use up rooms the event needs.
- **Charging for nights past the booked checkout is written but switched off.** Those guests are checked out with no extra charge.

## Food

- **A meal needs a reason to be on site:** a stay, an Adhyayan with food, or an Utsav. Residents, Seva Kutir, guests and food admins are exempt. This stops people booking meals remotely.

## Events and travel

- **Utsav packages 21, 18 and 20 are hard-coded as exclusive.** Package 21 (Samvatsari) already includes the other two. Other packages may overlap. If the packages are recreated with new IDs, the rule silently stops working.
- **A freed Utsav seat does not promote anyone from the waiting list.** A freed Adhyayan seat does.
- **Adhyayan attendance starts as "attended", and staff unmark absences.** Most people attend everything, so this is less work. If staff forget, the report overstates attendance. Only Research Centre events have attendance.
- **The Adhyayan feedback window counts 15 days from the start date, not the end date.** A five-day event leaves about ten days after it ends.

## Known trap

- **`CardDb` has one `UtsavBooking` in the model links, but a member can have several.** Loading Utsav bookings through the card returns only one. Query `UtsavBooking` directly.
