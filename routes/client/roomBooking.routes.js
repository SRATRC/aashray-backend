import express from 'express';
const router = express.Router();
import {
  ViewAllBookings,
  CancelBooking,
  FlatBookingMumukshu,
  ClosedDates
} from '../../controllers/client/roomBooking.controller.js';
import { validateCard } from '../../middleware/validate.js';
import CatchAsync from '../../utils/CatchAsync.js';

router.use(validateCard);

router.post('/cancel', CatchAsync(CancelBooking));
// DEPRECATED: Use unified booking endpoint instead
router.post('/flat', CatchAsync(FlatBookingMumukshu));
router.get('/closed-dates', CatchAsync(ClosedDates));
router.get('/bookings', CatchAsync(ViewAllBookings));

export default router;
