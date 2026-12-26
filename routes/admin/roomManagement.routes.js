import express from 'express';
const router = express.Router();
import {
  occupancyReport,
  manualCheckin,
  manualCheckout,
  roomBooking,
  flatBooking,
  fetchRoomBookingsByCard,
  bulkRoomBooking,
  getAllocationPriorities,
  updateAllocationPriority,
  deleteAllocationPriority,
  fetchKioskBookingsByCard,
  fetchFlatBookingsByCard,
  updateRoomBooking,
  roomList,
  blockRoom,
  createRoomBlock,
  cancelRoomBlock,
  bulkCancelRoomBlocks,
  unblockRoom,
  rcBlockList,
  blockRC,
  unblockRC,
  toggleRCBlockMode,
  ReservationReport,
  dayWiseGuestCountReport,
  availableRooms,
  updateRoom,
  flatList,
  flatReservationReport,
  flatCheckin,
  flatCheckout,
  cancelFlatBooking,
  availableRoomsForDay,
  updateBookingStatus,
  guestsByDateAndRoomtype,
  updateFlatBookingStatus,
  fetchLateCheckoutFees,
  revokeLateCheckoutFee,
  fetchRoomCredits,
  fetchRoomCreditHistory
} from '../../controllers/admin/roomManagement.controller.js';
import { auth, authorizeRoles } from '../../middleware/AdminAuth.js';
import { ROLE_OFFICE_ADMIN, ROLE_SUPER_ADMIN, ROLE_ROOM_ADMIN, ROLE_HOUSEKEEPING_ADMIN, ROLE_KIOSK_ADMIN } from '../../config/constants.js';
import {
  fetchExemptions,
  createExemption,
  updateExemption,
  deleteExemption
} from '../../controllers/admin/stayExemption.controller.js';
import CatchAsync, { catchAsyncRetry } from '../../utils/CatchAsync.js';
import {
  generateTempCodeForAdmin,
  fetchTempCodesForAdmin
} from '../../controllers/wifi/wifi.controller.js';

router.use(auth);

// Allowed for housekeepingAdmin, officeAdmin, superAdmin, and roomAdmin
router.get('/occupancyReport', authorizeRoles(ROLE_HOUSEKEEPING_ADMIN, ROLE_OFFICE_ADMIN, ROLE_SUPER_ADMIN, ROLE_ROOM_ADMIN), CatchAsync(occupancyReport));

// Kiosk endpoints: accessible to kioskAdmin, officeAdmin, superAdmin, and roomAdmin
const kioskRoles = authorizeRoles(ROLE_KIOSK_ADMIN, ROLE_OFFICE_ADMIN, ROLE_SUPER_ADMIN, ROLE_ROOM_ADMIN);
router.get('/kiosk/bookings/:cardno', kioskRoles, CatchAsync(fetchKioskBookingsByCard));
router.put('/checkin/:bookingid', kioskRoles, CatchAsync(manualCheckin));
router.put('/checkout/:bookingid', kioskRoles, CatchAsync(manualCheckout));
router.put('/flat_checkin/:bookingid', kioskRoles, CatchAsync(flatCheckin));
router.put('/flat_checkout/:bookingid', kioskRoles, CatchAsync(flatCheckout));
router.post('/kiosk/wifi/generate_temp_code', kioskRoles, CatchAsync(generateTempCodeForAdmin));
router.get('/kiosk/wifi/fetch_temp_codes/:cardno', kioskRoles, CatchAsync(fetchTempCodesForAdmin));

router.use(authorizeRoles(ROLE_OFFICE_ADMIN, ROLE_SUPER_ADMIN, ROLE_ROOM_ADMIN));

// room routes
router.post('/bookForMumukshu', CatchAsync(roomBooking));
router.put('/update_room_booking', catchAsyncRetry(updateRoomBooking));
router.put('/update_booking_status', CatchAsync(updateBookingStatus));
router.get('/room_list', CatchAsync(roomList));
router.get('/available_rooms/:bookingid', CatchAsync(availableRooms));
router.get('/available_rooms_for_day', CatchAsync(availableRoomsForDay))
router.get('/fetch_room_bookings/:cardno', CatchAsync(fetchRoomBookingsByCard));

router.get('/allocation_priority', CatchAsync(getAllocationPriorities));
router.put('/allocation_priority', CatchAsync(updateAllocationPriority));
router.delete('/allocation_priority/:month', CatchAsync(deleteAllocationPriority));

router.get('/exemptions', CatchAsync(fetchExemptions));
router.post('/exemptions', CatchAsync(createExemption));
router.put('/exemptions/:id', CatchAsync(updateExemption));
router.delete('/exemptions/:id', CatchAsync(deleteExemption));
router.post('/bulk_book', catchAsyncRetry(bulkRoomBooking));

// flat routes
router.post('/bookFlat/:mobno', CatchAsync(flatBooking));
router.put('/flat_cancel/:bookingid', CatchAsync(cancelFlatBooking));
router.get('/flat_list', CatchAsync(flatList));
router.get('/fetch_flat_bookings/:cardno', CatchAsync(fetchFlatBookingsByCard));
router.put('/update_flat_booking_status', CatchAsync(updateFlatBookingStatus));


// room management routes
router.put('/block_room/:roomno', CatchAsync(blockRoom));
router.put('/unblock_room/:roomno', CatchAsync(unblockRoom));

router.post('/room_block', CatchAsync(createRoomBlock));
router.post('/room_block/bulk', CatchAsync(createRoomBlock));
router.delete('/room_block/:id', CatchAsync(cancelRoomBlock));
router.post('/room_block/bulk_cancel', CatchAsync(bulkCancelRoomBlocks));
router.put('/update_room/:roomno', CatchAsync(updateRoom));

// RC management routes
router.post('/block_rc', CatchAsync(blockRC));
router.put('/unblock_rc/:id', CatchAsync(unblockRC));
router.put('/toggle_rc_block_mode/:id', CatchAsync(toggleRCBlockMode));
router.get('/rc_block_list', CatchAsync(rcBlockList));

// reports
router.get('/reservation_report', CatchAsync(ReservationReport));
router.get('/flat_reservation_report', CatchAsync(flatReservationReport));
router.get('/daywise_report', CatchAsync(dayWiseGuestCountReport));
router.get('/guestsByDateAndRoomtype', CatchAsync(guestsByDateAndRoomtype));
router.get('/late-checkout-fees', CatchAsync(fetchLateCheckoutFees));
router.put('/late-checkout-fees/revoke', CatchAsync(revokeLateCheckoutFee));

router.get('/credits', CatchAsync(fetchRoomCredits));
router.get('/credits/history', CatchAsync(fetchRoomCreditHistory));

export default router;
