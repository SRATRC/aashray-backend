import {
  CardDb,
  RoomDb,
  RoomBlock,
  RoomAllocationPriority,
  RoomBooking,
  FlatBooking,
  Transactions,
  FlatDb,
  UtsavDb
} from '../../models/associations.js';
import {
  ROOM_STATUS_PENDING_CHECKIN,
  ROOM_STATUS_CHECKEDIN,
  ROOM_STATUS_CHECKEDOUT,
  ROOM_BLOCKED,
  ROOM_STATUS_AVAILABLE,
  STATUS_ACTIVE,
  STATUS_INACTIVE,
  STATUS_CANCELLED,
  ERR_BOOKING_NOT_FOUND,
  ERR_ROOM_ALREADY_BOOKED,
  ERR_CARD_NOT_FOUND,
  MSG_BOOKING_SUCCESSFUL,
  MSG_UPDATE_SUCCESSFUL,
  ERR_ROOM_NOT_FOUND,
  STATUS_ADMIN_CANCELLED,
  STATUS_WAITING,
  TYPE_ROOM,
  TYPE_FLAT,
  MSG_CANCEL_SUCCESSFUL,
  ERR_FLAT_ALREADY_BOOKED,
  STATUS_CASH_PENDING,
  STATUS_PAYMENT_PENDING,
  NAC_ROOM_PRICE,
  AC_ROOM_PRICE,
  STATUS_CREDITED,
  STATUS_PAYMENT_COMPLETED,
  STATUS_CASH_COMPLETED,
  ERR_TRANSACTION_NOT_FOUND,
  AMT_TYPE_LATE_CHECKOUT_ROOM,
  STATUS_CONFIRMED,
  ERR_BOOKING_ALREADY_CANCELLED,
  ERR_ROOM_FAILED_TO_BOOK,
  ERR_ROOM_NO_BED_AVAILABLE,
  ERR_INVALID_DATE,
  RESEARCH_CENTRE,
  MSG_ROLLING_WINDOW_ADMIN_WARNING,
  BOOKING_STATUS_PENDING,
  ROOM_ZONES,
  ROOM_BLOCK_ACTIVE,
  ROOM_BLOCK_CANCELLED
} from '../../config/constants.js';
import {
  checkFlatAlreadyBooked,
  calculateNights,
  validateDate,
  getBlockedDates,
  isBlockFromUtsav,
  sendUnifiedEmail
} from '../helper.js';
import {
  assertRoomsAvailableForMove,
  findRoomBookingsInRooms,
  bookDayVisit,
  checkRoomAlreadyBooked,
  createFlatBooking,
  isMumukshuFlatOwner,
  createRoomBooking,
  fetchBlockedRoomnos,
  roomCharge,
  getOverlappingRoomBookings,
  baseGender,
  getPriorityOrderForMonth,
  bookingGender,
  isSeniorCitizen,
  resolveSearchGenders
} from '../../helpers/roomBooking.helper.js';
import {
  checkRollingWindowLimitForCards,
  getRollingWindowWarning,
  getPromotionCapWarning,
  withWarning
} from '../../helpers/rollingWindow.helper.js';
import {
  adminCancelTransaction,
  createPendingTransaction,
  findUnpaidBookingTransaction,
  getPrimaryCheckoutTransaction,
  pickPrimaryCheckoutTransaction,
  UNPAID_TRANSACTION_STATUSES,
  fetchCategoryCredits,
  fetchCategoryCreditHistory
} from '../../helpers/transactions.helper.js';
import { sendDualUserNotifications } from '../../helpers/notification.helper.js';
import { sendRoomStatusChangeWhatsApp, sendFlatStatusChangeWhatsApp, sendUnifiedWhatsApp, sendLateCheckoutFeeWaivedWhatsApp } from '../../helpers/whatsapp.helper.js';
import { validateCard } from '../../helpers/card.helper.js';
import { v4 as uuidv4 } from 'uuid';
import Sequelize, { Op } from 'sequelize';
import { sendWhatsAppMessage } from '../../utils/sendWhatsAppMessage.js';
import { formatWhatsAppPhone } from '../../utils/phoneFormatter.js';
import moment from 'moment-timezone';
import BlockDates from '../../models/block_dates.model.js';
import getDates from '../../utils/getDates.js';
import database from '../../config/database.js';
import ApiError from '../../utils/ApiError.js';
import { QueryTypes } from 'sequelize';
import sequelize from '../../config/database.js';

const CHECKOUT_DEADLINE = '11:00:00';
const LATE_CHECKOUT_HALF = '15:00:00';
const MOVABLE_STATUSES = [
  STATUS_WAITING,
  STATUS_PAYMENT_PENDING,
  ROOM_STATUS_PENDING_CHECKIN,
  ROOM_STATUS_CHECKEDIN
];
// Stays more than 14 days overdue are excluded from kiosk self-checkout
// to prevent stale zombie bookings; staff handles them via the overdue report.
const KIOSK_CHECKEDIN_LOOKBACK_DAYS = 14;

const calcLateCheckoutFee = (roomType, isHalfDay) => {
  if (roomType === 'nac') {
    return isHalfDay ? NAC_ROOM_PRICE / 2 : NAC_ROOM_PRICE;
  }
  return isHalfDay ? AC_ROOM_PRICE / 2 : AC_ROOM_PRICE;
};

const handleSameDayCheckout = async ({
  booking,
  checkoutTime,
  dbTransaction,
  user
}) => {
  // On-time checkout ⇒ simply mark as checked-out.
  if (checkoutTime <= CHECKOUT_DEADLINE || booking.nights < 1) {
    await booking.update(
      { status: ROOM_STATUS_CHECKEDOUT, updatedBy: user.username },
      { transaction: dbTransaction }
    );
    return;
  }

  // Late checkout ⇒ add fee (half-day if before 3 PM, full-day otherwise).
  const isHalfDay = checkoutTime <= LATE_CHECKOUT_HALF;
  const lateCheckoutAmount = calcLateCheckoutFee(
    booking.roomtype || booking.roomType,
    isHalfDay
  );
  await Transactions.create(
    {
      cardno: booking.cardno, //TODO: should this be booking.cardno or booking.bookedBy?
      bookingid: uuidv4(),
      category: TYPE_ROOM,
      amount: lateCheckoutAmount,
      amt_type: AMT_TYPE_LATE_CHECKOUT_ROOM,
      status: STATUS_CASH_PENDING,
      description: `Late checkout fee for booking ${booking.bookingid} dated ${booking.checkout}`,
      updatedBy: user.username
    },
    { transaction: dbTransaction }
  );

  await booking.update(
    { status: ROOM_STATUS_CHECKEDOUT, updatedBy: user.username },
    { transaction: dbTransaction }
  );

  sendDualUserNotifications({
    primary: {
      token: booking.CardDb.token,
      title: 'Late checkout fee',
      body: `You have been charged for late checkout. Please pay ₹${lateCheckoutAmount}`
    },
    screen: '/pendingPayments'
  });
};

/**
 * Overstay checkout handler (guest stayed beyond original checkout date).
 */
const handleOverstayCheckout = async ({
  booking,
  today,
  dbTransaction,
  user
}) => {
  const totalNights = await calculateNights(booking.checkin, today);
  const newNights = totalNights - booking.nights;
  const guest = await validateCard(booking.cardno);

  const { bookingId } = await createRoomBooking(
    booking.cardno,
    booking.checkout,
    today,
    newNights,
    booking.roomtype,
    booking.gender,
    booking.floor_pref,
    guest,
    dbTransaction,
    { cashAllowed: true }
  );

  // Mark original booking as checked-out.
  await booking.update(
    { status: ROOM_STATUS_CHECKEDOUT, updatedBy: user.username },
    { transaction: dbTransaction }
  );

  // Also mark the auto-created extension booking as checked-out.
  await RoomBooking.update(
    { status: ROOM_STATUS_CHECKEDOUT, updatedBy: user.username },
    { where: { bookingid: bookingId }, transaction: dbTransaction }
  );
};

/**
 * Early checkout handler (guest leaves before planned checkout date).
 */
const handleEarlyCheckout = async ({
  booking,
  transaction,
  today,
  dbTransaction,
  user
}) => {
  const nights = await calculateNights(booking.checkin, today);
  const cardno = transaction?.cardno || booking.bookedBy || booking.cardno;
  const card = await validateCard(cardno);

  const newAmount = roomCharge(booking.roomtype) * nights;
  const originalAmount = transaction ? (transaction.amount + transaction.discount) : 0;

  if (transaction && newAmount > originalAmount) {
    throw new ApiError(
      400,
      'New amount is more than previously paid. This does not seem right.'
    );
  }

  const t = await database.transaction();

  // cancel the original booking and create a new booking
  await booking.update(
    {
      status: STATUS_ADMIN_CANCELLED,
      updatedBy: user.username
    },
    { transaction: t }
  );

  if (transaction) {
    await adminCancelTransaction(user, card, transaction, t);
  }

  // create a new booking with the new booking dates
  let bookingId = uuidv4();
  const newBooking = await RoomBooking.create(
    {
      bookingid: bookingId,
      roomno: booking.roomno,
      cardno: booking.cardno,
      bookedBy: booking.bookedBy,
      checkin: booking.checkin,
      checkout: today,
      nights,
      roomtype: booking.roomtype,
      gender: booking.gender,
      updatedBy: user.username,
      status: ROOM_STATUS_CHECKEDOUT
    },
    { transaction: t }
  );

  if (!newBooking) {
    throw new ApiError(400, ERR_ROOM_FAILED_TO_BOOK);
  }

  if (transaction) {
    const newTransaction = await createPendingTransaction(
      card,
      newBooking,
      TYPE_ROOM,
      newAmount,
      user.username,
      t,
      true
    );

    if (!newTransaction) {
      throw new ApiError(400, ERR_ROOM_FAILED_TO_BOOK);
    }
  }

  // need to commit the transaction before
  // the booking status is updated, as this transaction
  // holds a lock on the booking row
  await t.commit();

  // new booking's status needs to be set to 'checkedout'
  // after `createPendingTransaction` is called
  await newBooking.update(
    {
      status: ROOM_STATUS_CHECKEDOUT
    },
    {
      transaction: dbTransaction
    }
  );

  sendDualUserNotifications({
    primary: {
      token: card.token,
      title: 'Raj Sharan early checkout',
      body: "We noticed you checked out early. Adjustment amount has been credited to payer's account."
    },
    screen: '/bookings'
  });
};

export const manualCheckin = async (req, res) => {
  const t = await database.transaction();
  req.transaction = t;

  req.log.info('manual_checkin_start', { bookingid: req.params.bookingid });

  const today = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');

  const booking = await RoomBooking.findOne({
    where: {
      bookingid: req.params.bookingid,
      status: ROOM_STATUS_PENDING_CHECKIN
    }
  });

  if (!booking) {
    req.log.warn('manual_checkin_not_found', { bookingid: req.params.bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  if (booking.checkin > today) {
    req.log.warn('manual_checkin_too_early', { bookingid: booking.bookingid, checkin: booking.checkin, today });
    throw new ApiError(
      404,
      `Cannot check-in until ${booking.checkin}. Please ask the guest to create ` +
      `a new booking on the mobile app or you can create a new booking on admin with the ` +
      `desired check-in date.`
    );
  }

  const unpaidTransaction = await findUnpaidBookingTransaction(booking.bookingid, t);
  if (unpaidTransaction) {
    req.log.warn('manual_checkin_payment_pending', {
      bookingid: booking.bookingid,
      transactionStatus: unpaidTransaction.status,
      amount: unpaidTransaction.amount
    });
    throw new ApiError(400, 'Cannot check-in until payment is completed.');
  }

  const previousStatus = booking.status;
  await booking.update(
    {
      status: ROOM_STATUS_CHECKEDIN,
      updatedBy: req.user.username
    },
    { transaction: t }
  );

  await t.commit();
  req.log.info('manual_checkin_success', { bookingid: booking.bookingid, cardno: booking.cardno });

  try {
    await sendRoomStatusChangeWhatsApp(booking, previousStatus, { updatedBy: req.user.username });
  } catch (waErr) {
    req.log.error("Error sending checkin WhatsApp:", waErr);
  }

  return res
    .status(200)
    .send({ message: 'Successfully checked in', data: booking });
};

// TODO: send notifications for additional payments
export const manualCheckout = async (req, res) => {
  const dbTransaction = await database.transaction();
  req.transaction = dbTransaction;

  req.log.info('manual_checkout_start', { bookingid: req.params.bookingid });

  const booking = await RoomBooking.findOne({
    include: [
      {
        model: CardDb,
        attributes: ['issuedto', 'token']
      }
    ],
    where: {
      bookingid: req.params.bookingid,
      status: ROOM_STATUS_CHECKEDIN
    }
  });

  if (!booking) {
    req.log.warn('manual_checkout_not_found', { bookingid: req.params.bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  const transaction = await getPrimaryCheckoutTransaction(booking.bookingid, false, {
    transaction: dbTransaction
  });

  const previousStatus = booking.status;
  const nowIST = moment().tz('Asia/Kolkata');
  const today = nowIST.format('YYYY-MM-DD');
  const checkoutTime = nowIST.format('HH:mm:ss');

  req.log.info('manual_checkout_processing', { bookingid: booking.bookingid, cardno: booking.cardno, plannedCheckout: booking.checkout, today, checkoutTime });

  let checkoutOptions = {
    updatedBy: req.user.username,
    checkoutTime: nowIST.format("hh:mm a"),
    lateFee: 0
  };

  if (today === booking.checkout) {
    if (checkoutTime > CHECKOUT_DEADLINE && booking.nights >= 1) {
      const isHalfDay = checkoutTime <= LATE_CHECKOUT_HALF;
      const lateFee = calcLateCheckoutFee(booking.roomtype, isHalfDay);
      checkoutOptions.lateFee = lateFee;
      checkoutOptions.checkoutTime = nowIST.format("hh:mm a");
    }
    await handleSameDayCheckout({
      booking,
      checkoutTime,
      dbTransaction,
      user: req.user
    });
  } else if (today > booking.checkout) {
    // await handleOverstayCheckout({
    //   booking,
    //   today,
    //   dbTransaction,
    //   user: req.user
    // });
    await booking.update(
      {
        status: ROOM_STATUS_CHECKEDOUT,
        updatedBy: req.user.username
      },
      { transaction: dbTransaction }
    );
  } else {
    await handleEarlyCheckout({
      booking,
      transaction,
      today,
      dbTransaction,
      user: req.user
    });
  }

  await dbTransaction.commit();
  req.log.info('manual_checkout_success', { bookingid: booking.bookingid, cardno: booking.cardno, today });

  try {
    if (today < booking.checkout) {
      // Find the new checkout booking created in handleEarlyCheckout
      const newCheckoutBooking = await RoomBooking.findOne({
        where: {
          roomno: booking.roomno,
          cardno: booking.cardno,
          checkout: today,
          status: ROOM_STATUS_CHECKEDOUT
        }
      });
      if (newCheckoutBooking) {
        await sendRoomStatusChangeWhatsApp(newCheckoutBooking, 'checked_in', checkoutOptions);
      }
    } else {
      await sendRoomStatusChangeWhatsApp(booking, previousStatus, checkoutOptions);
    }
  } catch (waErr) {
    req.log.error("Error sending checkout WhatsApp:", waErr);
  }

  return res.status(200).send({ message: 'Successfully checked out' });
};

export const cancelFlatBooking = async (req, res) => {
  const t = await database.transaction();
  req.transaction = t;

  req.log.info('cancel_flat_booking_start', { bookingid: req.params.bookingid });

  const booking = await FlatBooking.findOne({
    include: [
      {
        model: CardDb,
        attributes: ['issuedto', 'token']
      }
    ],
    where: {
      bookingid: req.params.bookingid,
      status: {
        [Sequelize.Op.notIn]: [
          ROOM_STATUS_CHECKEDIN,
          ROOM_STATUS_CHECKEDOUT,
          STATUS_ADMIN_CANCELLED,
          STATUS_CANCELLED
        ]
      }
    },
    transaction: t,
    lock: t.LOCK.UPDATE
  });

  if (!booking) {
    req.log.warn('cancel_flat_booking_not_found', { bookingid: req.params.bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  const originalStatus = booking.status;
  await booking.update(
    {
      status: STATUS_ADMIN_CANCELLED,
      updatedBy: req.user.username
    },
    { transaction: t }
  );

  const transaction = await getPrimaryCheckoutTransaction(booking.bookingid, true, {
    transaction: t
  });
  if (transaction) {
    const payerCardno = transaction.cardno || booking.bookedBy || booking.cardno;
    const payerCard = await validateCard(payerCardno);
    await adminCancelTransaction(req.user, payerCard, transaction, t);
  }

  await t.commit();
  req.log.info('cancel_flat_booking_success', { bookingid: booking.bookingid, cardno: booking.cardno });

  try {
    await sendFlatStatusChangeWhatsApp(booking, originalStatus, { updatedBy: req.user.username });
  } catch (waErr) {
    req.log.error('Error sending flat booking cancellation WhatsApp:', waErr);
  }

  sendDualUserNotifications({
    primary: {
      token: booking.CardDb.token,
      title: 'Flat Booking Cancelled by Admin',
      body: `Your flat booking from ${moment(booking.checkin).format(
        'Do MMM, YYYY'
      )} to ${moment(booking.checkout).format(
        'Do MMM, YYYY'
      )} has been cancelled by admin.`
    },
    bookedBy: booking.bookedBy && {
      cardno: booking.bookedBy,
      title: 'Flat Booking Cancelled by Admin',
      body: `Flat booking for ${booking.CardDb.issuedto.split(' ')[0]
        } from ${moment(booking.checkin).format('Do MMM, YYYY')} to ${moment(
          booking.checkout
        ).format('Do MMM, YYYY')} has been cancelled by admin.`
    },
    screen: '/bookings'
  });

  return res
    .status(200)
    .send({ message: MSG_CANCEL_SUCCESSFUL, data: booking });
};

export const flatCheckin = async (req, res) => {
  const t = await database.transaction();
  req.transaction = t;

  req.log.info('flat_checkin_start', { bookingid: req.params.bookingid });

  const today = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');

  const booking = await FlatBooking.findOne({
    where: {
      bookingid: req.params.bookingid,
      status: ROOM_STATUS_PENDING_CHECKIN
    }
  });

  if (!booking) {
    req.log.warn('flat_checkin_not_found', { bookingid: req.params.bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  if (booking.checkin > today) {
    req.log.warn('flat_checkin_too_early', { bookingid: booking.bookingid, checkin: booking.checkin, today });
    throw new ApiError(404, `Cannot check-in until ${booking.checkin}.`);
  }

  const unpaidTransaction = await findUnpaidBookingTransaction(booking.bookingid, t);
  if (unpaidTransaction) {
    req.log.warn('flat_checkin_payment_pending', {
      bookingid: booking.bookingid,
      transactionStatus: unpaidTransaction.status,
      amount: unpaidTransaction.amount
    });
    throw new ApiError(400, 'Cannot check-in until payment is completed.');
  }

  const originalStatus = booking.status;
  await booking.update(
    {
      status: ROOM_STATUS_CHECKEDIN,
      updatedBy: req.user.username
    },
    { transaction: t }
  );

  await t.commit();
  req.log.info('flat_checkin_success', { bookingid: booking.bookingid, cardno: booking.cardno });

  try {
    await sendFlatStatusChangeWhatsApp(booking, originalStatus, { updatedBy: req.user.username });
  } catch (waErr) {
    req.log.error('Error sending flat checkin WhatsApp:', waErr);
  }

  return res
    .status(200)
    .send({ message: 'Successfully checked in', data: booking });
};

export const flatCheckout = async (req, res) => {
  const t = await database.transaction();
  req.transaction = t;

  req.log.info('flat_checkout_start', { bookingid: req.params.bookingid });

  const booking = await FlatBooking.findOne({
    where: {
      bookingid: req.params.bookingid,
      status: ROOM_STATUS_CHECKEDIN
    }
  });

  if (!booking) {
    req.log.warn('flat_checkout_not_found', { bookingid: req.params.bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  const today = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
  const originalStatus = booking.status;

  let creditPayerCard = null;

  if (today < booking.checkout) {
    // Early Checkout
    const nights = await calculateNights(booking.checkin, today);

    // Handle early checkout credit adjustment if a paid transaction exists
    const transaction = await getPrimaryCheckoutTransaction(booking.bookingid, true, {
      transaction: t
    });

    if (transaction) {
      const cardno = transaction.cardno || booking.bookedBy || booking.cardno;
      const card = await validateCard(cardno);
      const newAmount = roomCharge('nac') * nights;
      const originalAmount = transaction.amount + transaction.discount;

      if (newAmount > originalAmount) {
        throw new ApiError(
          400,
          'New amount is more than previously paid. This does not seem right.'
        );
      }

      if (newAmount < originalAmount) {
        // Cancel the original transaction (issues room credits to payer)
        await adminCancelTransaction(req.user, card, transaction, t);

        // Create new transaction for the actual nights stayed if nights > 0
        if (newAmount > 0) {
          await createPendingTransaction(
            card,
            booking,
            TYPE_FLAT,
            newAmount,
            req.user.username,
            t,
            true
          );
        }

        creditPayerCard = card;
      }
    }

    await booking.update(
      {
        nights,
        checkout: today,
        status: ROOM_STATUS_CHECKEDOUT,
        updatedBy: req.user.username
      },
      { transaction: t }
    );
  } else {
    // Same-day or Late/Past Checkout (today >= booking.checkout)
    await booking.update(
      {
        status: ROOM_STATUS_CHECKEDOUT,
        updatedBy: req.user.username
      },
      { transaction: t }
    );
  }

  await t.commit();
  req.log.info('flat_checkout_success', { bookingid: booking.bookingid, cardno: booking.cardno, today });

  if (creditPayerCard) {
    sendDualUserNotifications({
      primary: {
        token: creditPayerCard.token,
        title: 'Flat early checkout',
        body: "We noticed your guest checked out early. Adjustment amount has been credited to your account as room credits."
      },
      screen: '/bookings'
    });
  }

  try {
    await sendFlatStatusChangeWhatsApp(booking, originalStatus, { updatedBy: req.user.username });
  } catch (waErr) {
    req.log.error('Error sending flat checkout WhatsApp:', waErr);
  }

  return res.status(200).send({ message: 'Successfully checked out' });
};

export const roomBooking = async (req, res) => {
  const { mobno, cardno, checkin_date, checkout_date, room_type, floor_pref } =
    req.body;

  req.log.info('room_booking_start', { cardno, mobno, checkin_date, checkout_date, room_type });

  if (checkin_date > checkout_date) {
    throw new ApiError(400, ERR_INVALID_DATE);
  }

  const card = mobno
    ? await CardDb.findOne({ where: { mobno } })
    : await CardDb.findOne({ where: { cardno } });

  if (!card) {
    req.log.warn('room_booking_card_not_found', { cardno, mobno });
    throw new ApiError(400, ERR_CARD_NOT_FOUND);
  }

  if (await checkRoomAlreadyBooked(checkin_date, checkout_date, card.cardno)) {
    req.log.warn('room_booking_already_booked', { cardno: card.cardno, checkin_date, checkout_date });
    throw new ApiError(400, ERR_ROOM_ALREADY_BOOKED);
  }
  if (await checkFlatAlreadyBooked(checkin_date, checkout_date, card.cardno)) {
    req.log.warn('room_booking_flat_overlap', { cardno: card.cardno, checkin_date, checkout_date });
    throw new ApiError(400, ERR_FLAT_ALREADY_BOOKED);
  }

  const t = await database.transaction();
  req.transaction = t;

  const nights = await calculateNights(checkin_date, checkout_date);

  // Non-blocking: admin bookings over the cap still go through; the warning is
  // returned in the success response so staff are informed.
  const rollingWarning = await getRollingWindowWarning({
    card,
    checkin: checkin_date,
    checkout: checkout_date,
    t
  });

  var booking = undefined;
  if (nights == 0) {
    booking = await bookDayVisit(
      card.cardno,
      checkin_date,
      checkout_date,
      null,
      card.cardno,
      t
    );
  } else {
    booking = await createRoomBooking(
      card.cardno,
      checkin_date,
      checkout_date,
      nights,
      room_type,
      card.gender,
      floor_pref,
      card,
      t,
      { cashAllowed: true }
    );
  }

  await t.commit();
  const bookingIdToUse = nights === 0 ? booking.bookingid : booking.bookingId;
  if (bookingIdToUse != null) {
    let bookingIds = {};
    bookingIds[TYPE_ROOM] = [bookingIdToUse];
    sendUnifiedEmail(card.cardno, bookingIds, card, STATUS_CONFIRMED, 'unifiedBookingEmail', false);
  }

  if (bookingIdToUse) {
    (async () => {
      try {
        const freshBooking = await RoomBooking.findOne({
          where: { bookingid: bookingIdToUse }
        });
        if (freshBooking) {
          await sendUnifiedWhatsApp(
            card.cardno,
            [],
            [],
            [],
            [],
            [freshBooking],
            null
          );
        }
      } catch (waErr) {
        req.log.error('Error sending room booking WhatsApp notification:', waErr);
      }
    })();
  }

  sendDualUserNotifications({
    primary: {
      token: card.token,
      title: 'Raj Sharan Booking by Admin',
      body:
        'Your stay has been booked from ' +
        moment(checkin_date).format('Do MMM, YYYY') +
        ' to ' +
        moment(checkout_date).format('Do MMM, YYYY') +
        ' by admin.'
    },
    screen: '/bookings'
  });
  req.log.info('room_booking_success', { cardno: card.cardno, checkin_date, checkout_date, bookingId: booking.bookingId });
  return res.status(201).send(
    withWarning({ message: MSG_BOOKING_SUCCESSFUL }, rollingWarning)
  );
};

export const flatBooking = async (req, res) => {
  req.log.info('flat_booking_start', { mobno: req.params.mobno, checkin_date: req.body.checkin_date, checkout_date: req.body.checkout_date, flat_no: req.body.flat_no });

  if (req.body.checkin_date > req.body.checkout_date) {
    throw new ApiError(400, ERR_INVALID_DATE);
  }

  const card = await CardDb.findOne({
    attributes: [
      'id',
      'cardno',
      'issuedto',
      'gender',
      'mobno',
      'email',
      'credits',
      'token',
      'res_status'
    ],
    where: {
      mobno: req.params.mobno
    }
  });

  if (!card) {
    req.log.warn('flat_booking_card_not_found', { mobno: req.params.mobno });
    throw new ApiError(404, ERR_CARD_NOT_FOUND);
  }

  if (
    await checkFlatAlreadyBooked(
      req.body.checkin_date,
      req.body.checkout_date,
      card.cardno
    )
  ) {
    req.log.warn('flat_booking_already_booked', { cardno: card.cardno, checkin_date: req.body.checkin_date, checkout_date: req.body.checkout_date });
    throw new ApiError(400, ERR_FLAT_ALREADY_BOOKED);
  }
  if (
    await checkRoomAlreadyBooked(
      req.body.checkin_date,
      req.body.checkout_date,
      card.cardno
    )
  ) {
    req.log.warn('flat_booking_room_overlap', { cardno: card.cardno, checkin_date: req.body.checkin_date, checkout_date: req.body.checkout_date });
    throw new ApiError(400, ERR_ROOM_ALREADY_BOOKED);
  }

  const nights = await calculateNights(
    req.body.checkin_date,
    req.body.checkout_date
  );

  const t = await database.transaction();
  req.transaction = t;

  // Non-blocking: admin flat bookings over the cap still go through; the
  // warning is returned in the success response so staff are informed.
  const rollingWarning = await getRollingWindowWarning({
    card,
    checkin: req.body.checkin_date,
    checkout: req.body.checkout_date,
    t
  });

  const booking = await createFlatBooking(
    card.cardno,
    req.body.checkin_date,
    req.body.checkout_date,
    nights,
    req.body.flat_no,
    card,
    req.user.username,
    t,
    true
  );

  await t.commit();
  if (booking.bookingId != null) {
    let bookingIds = {};
    bookingIds[TYPE_FLAT] = [booking.bookingId];
    sendUnifiedEmail(card.cardno, bookingIds, card, STATUS_CONFIRMED, 'unifiedBookingEmail', false);
  }

  if (booking.bookingId) {
    (async () => {
      try {
        const [freshBooking, flatDetails] = await Promise.all([
          FlatBooking.findOne({
            where: { bookingid: booking.bookingId }
          }),
          FlatDb.findOne({
            where: { flatno: req.body.flat_no }
          })
        ]);
        if (freshBooking) {
          // Notify the attendee
          await sendUnifiedWhatsApp(
            card.cardno,
            [],
            [],
            [freshBooking],
            [],
            [],
            null
          );

          // If flat has an owner and flat owner is different from attendee, notify owner too
          if (flatDetails && flatDetails.owner && flatDetails.owner !== card.cardno) {
            await sendUnifiedWhatsApp(
              flatDetails.owner,
              [],
              [],
              [freshBooking],
              [],
              [],
              card.cardno
            );
          }
        }
      } catch (waErr) {
        req.log.error('Error sending flat booking WhatsApp notification:', waErr);
      }
    })();
  }

  sendDualUserNotifications({
    primary: {
      token: card.token,
      title: 'Flat Booking by Admin',
      body:
        'Your flat booking for flat no. ' +
        req.body.flat_no +
        ' has been confirmed from ' +
        moment(booking.checkin).format('Do MMM, YYYY') +
        ' to ' +
        moment(booking.checkout).format('Do MMM, YYYY') +
        ' by admin.'
    },
    screen: '/bookings'
  });

  req.log.info('flat_booking_success', { cardno: card.cardno, flat_no: req.body.flat_no, checkin: req.body.checkin_date, checkout: req.body.checkout_date, bookingId: booking.bookingId });
  return res.status(201).send(
    withWarning({ message: MSG_BOOKING_SUCCESSFUL }, rollingWarning)
  );
};

export const fetchAllRoomBookings = async (req, res) => {
  req.log.info('fetch_all_room_bookings_start');

  const bookings = await RoomBooking.findAll({
    order: [['checkin', 'ASC']]
  });

  req.log.info('fetch_all_room_bookings_success', { count: bookings.length });
  return res.status(200).send({ message: 'Fetched bookings', data: bookings });
};

export const fetchAllFlatBookings = async (req, res) => {
  req.log.info('fetch_all_flat_bookings_start');

  const bookings = await FlatBooking.findAll({
    order: [['checkin', 'ASC']]
  });

  req.log.info('fetch_all_flat_bookings_success', { count: bookings.length });
  return res.status(200).send({ message: 'Fetched bookings', data: bookings });
};

const kioskCheckoutPreview = async (booking, isFlat, today, nowTime, transaction, bookerNameMap) => {
  if (booking.status !== ROOM_STATUS_CHECKEDIN) return null;

  if (today === booking.checkout) {
    if (!isFlat && nowTime > CHECKOUT_DEADLINE && booking.nights >= 1) {
      return {
        late_fee: calcLateCheckoutFee(booking.roomtype, nowTime <= LATE_CHECKOUT_HALF)
      };
    }
    return null;
  }

  if (today < booking.checkout) {
    if (!transaction) return null;
    const nights = await calculateNights(booking.checkin, today);
    const newAmount = roomCharge(isFlat ? 'nac' : booking.roomtype) * nights;
    const paid =
      transaction.status === STATUS_PAYMENT_COMPLETED ||
      transaction.status === STATUS_CASH_COMPLETED;
    const refund = paid
      ? Number(transaction.amount) + Number(transaction.discount)
      : Number(transaction.discount);
    const credit = refund - newAmount;
    if (credit <= 0) return null;

    const payerCardno = transaction.cardno || booking.bookedBy || booking.cardno;
    const isSelfBooked = !payerCardno || payerCardno === booking.cardno;
    const payerName = !isSelfBooked
      ? (bookerNameMap?.get(payerCardno) || null)
      : null;

    return {
      credit,
      is_self_booked: isSelfBooked,
      payer_name: payerName
    };
  }

  return null;
};

export const fetchKioskBookingsByCard = async (req, res) => {
  const cardno = req.params.cardno?.trim();
  if (!cardno) {
    throw new ApiError(400, 'Card number is required');
  }

  req.log.info('fetch_kiosk_bookings_by_card_start', { cardno });

  const nowIST = moment().tz('Asia/Kolkata');
  const today = nowIST.format('YYYY-MM-DD');
  const nowTime = nowIST.format('HH:mm:ss');
  const kioskLookbackCutoff = moment(today).subtract(KIOSK_CHECKEDIN_LOOKBACK_DAYS, 'days').format('YYYY-MM-DD');
  const activeStayWhere = {
    cardno,
    [Sequelize.Op.or]: [
      {
        status: ROOM_STATUS_CHECKEDIN,
        checkout: { [Sequelize.Op.gte]: kioskLookbackCutoff }
      },
      {
        status: ROOM_STATUS_PENDING_CHECKIN,
        checkout: { [Sequelize.Op.gte]: today }
      },
      {
        status: STATUS_PAYMENT_PENDING,
        checkout: { [Sequelize.Op.gte]: today }
      }
    ]
  };

  const bookingAttributes = [
    'bookingid',
    'cardno',
    'bookedBy',
    'checkin',
    'checkout',
    'nights',
    'status',
    'updatedAt'
  ];

  // Batch 1: Query CardDb, RoomBooking, and FlatBooking in parallel
  const [cardDetails, roomBookings, flatBookings] = await Promise.all([
    CardDb.findOne({
      where: { cardno },
      attributes: ['cardno', 'issuedto']
    }),
    RoomBooking.findAll({
      where: activeStayWhere,
      attributes: [...bookingAttributes, 'roomno', 'roomtype'],
      include: [
        {
          model: CardDb,
          as: 'bookedByCard',
          attributes: ['cardno', 'issuedto']
        }
      ],
      order: [['checkin', 'ASC']]
    }),
    FlatBooking.findAll({
      where: activeStayWhere,
      attributes: [...bookingAttributes, 'flatno'],
      include: [
        {
          model: CardDb,
          as: 'bookedByCard',
          attributes: ['cardno', 'issuedto']
        },
        {
          model: FlatDb,
          attributes: ['flatno', 'owner'],
          include: [
            {
              model: CardDb,
              attributes: ['cardno', 'issuedto']
            }
          ]
        }
      ],
      order: [['checkin', 'ASC']]
    })
  ]);

  if (!cardDetails) {
    throw new ApiError(404, 'Card not found');
  }

  const allBookings = [...roomBookings, ...flatBookings];
  const allBookingIds = allBookings.map((b) => b.bookingid);

  // Batch 2: Fetch transactions for all active bookings (ordered earliest first to match checkout resolution)
  const transactions = allBookingIds.length
    ? await Transactions.findAll({
        where: {
          bookingid: allBookingIds
        },
        order: [['createdAt', 'ASC']]
      })
    : [];

  const txListMap = new Map();
  for (const t of transactions) {
    if (!txListMap.has(t.bookingid)) txListMap.set(t.bookingid, []);
    txListMap.get(t.bookingid).push(t);
  }

  // Collect distinct payer cards from transactions to resolve payer names for checkout preview
  const relevantCardnos = transactions
    .map((t) => t.cardno)
    .filter((c) => c && c !== cardno);

  const uniqueCardnos = [...new Set(relevantCardnos)];

  const bookerCards = uniqueCardnos.length
    ? await CardDb.findAll({
        where: { cardno: uniqueCardnos },
        attributes: ['cardno', 'issuedto']
      })
    : [];

  const bookerNameMap = new Map(bookerCards.map((c) => [c.cardno, c.issuedto]));

  const withPreview = (isFlat) => async (booking) => {
    const plain = booking.get({ plain: true });
    const { bookedBy, bookedByCard, FlatDb: flatInfo, ...publicFields } = plain;

    const ownerCardno = flatInfo?.owner;
    const ownerName = flatInfo?.CardDb?.issuedto || null;
    const isOwner = Boolean(
      isFlat &&
      ownerCardno &&
      String(ownerCardno).trim() === String(booking.cardno).trim()
    );

    const isThirdParty = Boolean(
      bookedBy &&
      String(bookedBy).trim() !== '' &&
      String(bookedBy).trim() !== String(booking.cardno).trim()
    );

    const bookerName = isThirdParty ? (bookedByCard?.issuedto || null) : null;

    const bTxs = txListMap.get(publicFields.bookingid) || [];
    const tx = pickPrimaryCheckoutTransaction(bTxs, isFlat);
    const pendingTx = bTxs.find(
      (t) => UNPAID_TRANSACTION_STATUSES.includes(t.status) && Number(t.amount) > 0
    );
    const hasUnpaidPayment = Boolean(pendingTx || publicFields.status === STATUS_PAYMENT_PENDING);
    const unpaidAmount = pendingTx ? Number(pendingTx.amount) : 0;

    return {
      ...publicFields,
      is_flat: isFlat,
      is_owner: isOwner,
      is_third_party: isThirdParty,
      owner_name: isOwner ? null : ownerName,
      booker_name: bookerName,
      has_unpaid_payment: hasUnpaidPayment,
      unpaid_amount: unpaidAmount,
      checkout_preview: await kioskCheckoutPreview(booking, isFlat, today, nowTime, tx, bookerNameMap)
    };
  };

  const [roomBookingsOut, flatBookingsOut] = await Promise.all([
    Promise.all(roomBookings.map(withPreview(false))),
    Promise.all(flatBookings.map(withPreview(true)))
  ]);

  req.log.info('fetch_kiosk_bookings_by_card_success', {
    cardno,
    roomBookingsCount: roomBookings.length,
    flatBookingsCount: flatBookings.length
  });

  return res.status(200).send({
    message: 'Fetched bookings',
    data: {
      room_booking: roomBookingsOut,
      flat_booking: flatBookingsOut,
      card_details: cardDetails
    }
  });
};

export const fetchRoomBookingsByCard = async (req, res) => {
  const cardno = req.params.cardno;
  req.log.info('fetch_room_bookings_by_card_start', { cardno });

  const bookings = await RoomBooking.findAll({
    where: { cardno },
    order: [['checkin', 'ASC']]
  });

  req.log.info('fetch_room_bookings_by_card_success', { cardno, count: bookings.length });
  return res.status(200).send({ message: 'Fetched bookings', data: bookings });
};

export const fetchFlatBookingsByCard = async (req, res) => {
  const cardno = req.params.cardno;
  req.log.info('fetch_flat_bookings_by_card_start', { cardno });

  const bookings = await FlatBooking.findAll({
    where: { cardno },
    order: [['checkin', 'ASC']]
  });

  req.log.info('fetch_flat_bookings_by_card_success', { cardno, count: bookings.length });
  return res.status(200).send({ message: 'Fetched bookings', data: bookings });
};

const notifyRoomChange = async (booking, roomno, log) => {
  sendDualUserNotifications({
    primary: {
      token: booking.CardDb.token,
      title: 'Room number changed',
      body: `Your room number has been changed to ${roomno}`
    },
    screen: '/bookings'
  });

  const phone = booking.CardDb.mobno;
  if (!phone) return;
  try {
    await sendWhatsAppMessage(
      formatWhatsAppPhone(phone, booking.CardDb.country),
      'room_number_updated',
      [
        {
          type: 'body',
          parameters: [
            { type: 'text', text: booking.CardDb.issuedto || 'Mumukshu' },
            { type: 'text', text: roomno },
            { type: 'text', text: moment(booking.checkin).format('DD-MM-YYYY') },
            { type: 'text', text: moment(booking.checkout).format('DD-MM-YYYY') }
          ]
        }
      ]
    );
  } catch (err) {
    log.error('room_change_whatsapp_failed', { bookingid: booking.bookingid, error: err.message });
  }
};

// `moves` lets staff give this guest a taken room by moving the guests who hold it
// to other rooms in the same step: [{ bookingid, roomno }].
export const updateRoomBooking = async (req, res) => {
  const { bookingid, roomno, moves = [] } = req.body;

  req.log.info('update_room_booking_start', { bookingid, roomno, moves });

  if (!Array.isArray(moves) || moves.some((m) => !m?.bookingid || !m?.roomno)) {
    throw new ApiError(400, 'Each guest to move needs a booking and a new room');
  }
  const newRooms = new Map([...moves, { bookingid, roomno }].map((m) => [m.bookingid, m.roomno]));
  if (newRooms.size !== moves.length + 1) {
    throw new ApiError(400, 'A guest can be moved only once');
  }

  const t = await database.transaction();
  req.transaction = t;

  const bookings = await RoomBooking.findAll({
    include: [
      {
        model: CardDb,
        attributes: ['issuedto', 'token', 'cardno', 'mobno', 'country']
      }
    ],
    where: { bookingid: [...newRooms.keys()] },
    transaction: t,
    lock: t.LOCK.UPDATE
  });

  if (bookings.length !== newRooms.size) {
    req.log.warn('update_room_booking_not_found', { bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }
  const booking = bookings.find((b) => b.bookingid === bookingid);
  if (moves.length && !MOVABLE_STATUSES.includes(booking.status)) {
    throw new ApiError(409, 'This booking has changed. Please open it again.');
  }
  const others = bookings.filter((b) => b.bookingid !== bookingid);
  if (others.some((b) => b.roomno !== roomno || !MOVABLE_STATUSES.includes(b.status))) {
    throw new ApiError(409, `The guests in room ${roomno} have changed. Please pick the room again.`);
  }

  await assertRoomsAvailableForMove(bookings, newRooms, t);

  for (const booking of bookings) {
    const newRoom = newRooms.get(booking.bookingid);
    await booking.update(
      {
        roomno: newRoom,
        ...(newRoom !== 'NA' && { gender: bookingGender(baseGender(booking.gender), true, newRoom) }),
        updatedBy: req.user.username
      },
      { transaction: t }
    );
  }

  await t.commit();
  req.log.info('update_room_booking_success', { bookingid, roomno, moves });

  await Promise.all(bookings.map((b) => notifyRoomChange(b, b.roomno, req.log)));

  return res.status(200).send({ message: MSG_UPDATE_SUCCESSFUL });
};

export const updateFlatBooking = async (req, res) => {
  const { bookingid, flatno, checkin_date, checkout_date, status } = req.body;

  req.log.info('update_flat_booking_start', { bookingid, flatno, checkin_date, checkout_date, status });

  validateDate(checkin_date, checkout_date);

  const nights = await calculateNights(checkin_date, checkout_date);
  const booking = await FlatBooking.findOne({
    include: [
      {
        model: CardDb,
        attributes: ['issuedto', 'token']
      }
    ],
    where: { bookingid }
  });
  if (!booking) {
    req.log.warn('update_flat_booking_not_found', { bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  const originalStatus = booking.status;
  await booking.update({
    flatno,
    checkin: checkin_date,
    checkout: checkout_date,
    nights,
    status,
    updatedBy: req.user.username
  });

  sendDualUserNotifications({
    primary: {
      token: booking.CardDb.token,
      title: 'Flat booking updated',
      body: 'Your flat booking has been updated by admin. Please check your bookings.'
    },
    screen: '/bookings'
  });

  req.log.info('update_flat_booking_success', { bookingid, flatno, status });

  if (status && status !== originalStatus) {
    try {
      await sendFlatStatusChangeWhatsApp(booking, originalStatus, { updatedBy: req.user.username });
    } catch (waErr) {
      req.log.error('Error sending flat booking update status WhatsApp:', waErr);
    }
  }

  return res.status(200).send({ message: MSG_UPDATE_SUCCESSFUL });
};

export const roomList = async (req, res) => {
  req.log.info('room_list_start');

  const today = todayInIndia();

  const result = await RoomDb.findAll({
    attributes: ['roomno', 'roomtype', 'gender', 'roomstatus'],
    where: {
      roomno: {
        [Sequelize.Op.notIn]: ['NA', 'WL']
      }
    },
    include: [
      {
        model: RoomBlock,
        as: 'blocks',
        where: { status: ROOM_BLOCK_ACTIVE },
        required: false,
        attributes: ['id', 'start_date', 'end_date', 'reason']
      }
    ]
  });

  const data = result.map((room) => {
    const plainRoom = room.toJSON();
    plainRoom.blocks = (plainRoom.blocks || []).map((block) => ({
      ...block,
      isExpired: Boolean(block.end_date && block.end_date < today),
      isCurrent:
        block.start_date <= today && (!block.end_date || block.end_date >= today),
      isFuture: Boolean(block.start_date > today)
    }));
    return plainRoom;
  });

  req.log.info('room_list_success', { count: data.length });
  return res.status(200).send({ message: 'Success', data });
};

export const flatList = async (req, res) => {
  req.log.info('flat_list_start');

  const flats = await FlatDb.findAll({
    attributes: [[Sequelize.fn('DISTINCT', Sequelize.col('flatno')), 'flatno']]
  });

  req.log.info('flat_list_success', { count: flats.length });
  return res.status(200).send({ message: 'Success', data: flats });
};

export const availableRooms = async (req, res) => {
  const bookingid = req.params.bookingid;
  req.log.info('available_rooms_start', { bookingid });

  const booking = await RoomBooking.findOne({
    where: { bookingid }
  });

  if (!booking) {
    req.log.warn('available_rooms_booking_not_found', { bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  const card = await CardDb.findOne({
    where: { cardno: booking.cardno },
    attributes: ['dob']
  });
  const isSenior = isSeniorCitizen(card?.dob, booking.checkin);
  const genders = resolveSearchGenders(booking.gender, isSenior);

  const blockedRoomnos = await fetchBlockedRoomnos(booking.checkin, booking.checkout);
  const rooms = (await findAllRoomsUnfiltered(booking.roomtype, genders)).filter(
    (room) => !blockedRoomnos.includes(room.roomno)
  );
  const taken = await findRoomBookingsInRooms(
    rooms.map((room) => room.roomno),
    booking
  );
  const data = rooms.map((room) => ({
    ...room.toJSON(),
    takenBy: taken
      .filter((b) => b.roomno === room.roomno)
      .map((b) => ({
        bookingid: b.bookingid,
        name: b.CardDb?.issuedto,
        checkin: b.checkin,
        checkout: b.checkout,
        status: b.status
      }))
  }));

  req.log.info('available_rooms_success', { bookingid, roomtype: booking.roomtype, count: rooms.length });
  return res
    .status(200)
    .send({ message: 'Fetched available rooms', data });
};

export const availableRoomsForDay = async (req, res) => {
  const { date, roomtype, gender } = req.query;
  req.log.info('available_rooms_for_day_start', { date, roomtype, gender });

  const rooms = await findAllRoomsForDay(date, roomtype, gender);

  req.log.info('available_rooms_for_day_success', { date, roomtype, count: rooms.length });
  return res.status(200).send({
    message: 'Fetched available rooms',
    data: rooms
  });
};

export const blockRoom = async (req, res) => {
  const t = await database.transaction();
  req.transaction = t;

  req.log.info('block_room_start', { roomno: req.params.roomno });

  const rooms = await RoomDb.findAll({
    where: {
      roomno: {
        [Sequelize.Op.like]: `${req.params.roomno}%`
      },
      roomstatus: { [Sequelize.Op.not]: ROOM_BLOCKED }
    },
    transaction: t,
    lock: t.LOCK.UPDATE
  });

  if (rooms.length == 0) {
    req.log.warn('block_room_not_found', { roomno: req.params.roomno });
    throw new ApiError(400, ERR_ROOM_NOT_FOUND);
  }

  const permanentBlocks = await RoomBlock.findAll({
    attributes: ['roomno'],
    where: {
      roomno: { [Op.in]: rooms.map((r) => r.roomno) },
      status: ROOM_BLOCK_ACTIVE,
      end_date: null
    },
    transaction: t
  });
  const hasPermanentBlock = new Set(permanentBlocks.map((b) => b.roomno));

  const today = todayInIndia();
  for (const room of rooms) {
    await room.update(
      {
        roomstatus: ROOM_BLOCKED,
        updatedBy: req.user.username
      },
      { transaction: t }
    );
    if (hasPermanentBlock.has(room.roomno)) continue;
    await RoomBlock.create(
      {
        roomno: room.roomno,
        start_date: today,
        end_date: null,
        reason: 'Admin blocked',
        status: ROOM_BLOCK_ACTIVE,
        createdBy: req.user.username,
        updatedBy: req.user.username
      },
      { transaction: t }
    );
  }

  await t.commit();
  req.log.info('block_room_success', { roomno: req.params.roomno, count: rooms.length });
  return res.status(200).send({ message: MSG_UPDATE_SUCCESSFUL });
};

export const unblockRoom = async (req, res) => {
  const t = await database.transaction();
  req.transaction = t;

  req.log.info('unblock_room_start', { roomno: req.params.roomno });

  const rooms = await RoomDb.findAll({
    where: {
      roomno: {
        [Sequelize.Op.like]: `${req.params.roomno}%`
      },
      roomstatus: ROOM_BLOCKED
    }
  });

  if (rooms.length == 0) {
    req.log.warn('unblock_room_not_found', { roomno: req.params.roomno });
    throw new ApiError(400, ERR_ROOM_NOT_FOUND);
  }

  for (const room of rooms) {
    await room.update(
      {
        roomstatus: ROOM_STATUS_AVAILABLE,
        updatedBy: req.user.username
      },
      { transaction: t }
    );
    await RoomBlock.update(
      { status: ROOM_BLOCK_CANCELLED, updatedBy: req.user.username },
      { where: { roomno: room.roomno, status: ROOM_BLOCK_ACTIVE, end_date: null }, transaction: t }
    );
  }

  await t.commit();
  req.log.info('unblock_room_success', { roomno: req.params.roomno, count: rooms.length });
  return res.status(200).send({ message: MSG_UPDATE_SUCCESSFUL });
};

export const updateRoom = async (req, res) => {
  const { roomtype, gender } = req.body;
  const roomno = req.params.roomno;

  req.log.info('update_room_start', { roomno, roomtype, gender });

  const t = await database.transaction();
  req.transaction = t;

  const room = await RoomDb.findOne({
    where: { roomno }
  });

  if (!room) {
    req.log.warn('update_room_not_found', { roomno });
    throw new ApiError(400, ERR_ROOM_NOT_FOUND);
  }

  await room.update(
    {
      roomtype,
      gender,
      updatedBy: req.user.username
    },
    { transaction: t }
  );

  await t.commit();
  req.log.info('update_room_success', { roomno, roomtype, gender });
  return res.status(200).send({ message: MSG_UPDATE_SUCCESSFUL });
};

export const rcBlockList = async (req, res) => {
  req.log.info('rc_block_list_start');

  const today = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
  const blocked = await BlockDates.findAll({
    attributes: ['id', 'checkin', 'checkout', 'comments', 'status', 'allow_waitlist'],
    where: {
      checkout: { [Sequelize.Op.gte]: today }
    },
    order: [['checkin', 'ASC']]
  });

  req.log.info('rc_block_list_success', { count: blocked.length });
  return res
    .status(200)
    .send({ message: 'Fetched RC block list', data: blocked });
};

export const blockRC = async (req, res) => {
  const { checkin_date, checkout_date, comments, allow_waitlist = true } = req.body;
  req.log.info('block_rc_start', { checkin_date, checkout_date, comments, allow_waitlist });

  if (typeof allow_waitlist !== 'boolean') {
    throw new ApiError(400, 'allow_waitlist must be a boolean');
  }

  const blockedDates = await getBlockedDates(checkin_date, checkout_date);

  if (blockedDates.length > 0) {
    req.log.warn('block_rc_already_blocked', { checkin_date, checkout_date, conflictCount: blockedDates.length });
    throw new ApiError(
      400,
      'Already blocked on one or more of the given dates',
      blockedDates
    );
  }

  const block = await BlockDates.create({
    checkin: checkin_date,
    checkout: checkout_date,
    comments,
    allow_waitlist,
    updatedBy: req.user.username
  });

  if (!block) {
    throw new ApiError(400, 'Error occured while blocking RC');
  }

  req.log.info('block_rc_success', { checkin_date, checkout_date });
  return res.status(200).send({ message: 'Blocked RC successfully' });
};

export const unblockRC = async (req, res) => {
  req.log.info('unblock_rc_start', { id: req.params.id });

  const blocked = await BlockDates.findByPk(req.params.id);

  if (!blocked) {
    req.log.warn('unblock_rc_not_found', { id: req.params.id });
    throw new ApiError(404, 'Block record not found');
  }

  await blocked.update({
    status: STATUS_INACTIVE,
    updatedBy: req.user.username
  });

  req.log.info('unblock_rc_success', { id: req.params.id });
  return res.status(200).send({ message: 'Unblocked RC successfully' });
};

export const toggleRCBlockMode = async (req, res) => {
  const { id } = req.params;
  const { allow_waitlist } = req.body;
  req.log.info('toggle_rc_block_mode_start', { id, allow_waitlist });

  if (allow_waitlist !== undefined && typeof allow_waitlist !== 'boolean') {
    throw new ApiError(400, 'allow_waitlist must be a boolean');
  }

  const blocked = await BlockDates.findByPk(id);

  if (!blocked) {
    req.log.warn('toggle_rc_block_mode_not_found', { id });
    throw new ApiError(404, 'Block record not found');
  }

  if (blocked.status !== STATUS_ACTIVE) {
    throw new ApiError(400, 'Cannot change mode of an inactive block');
  }

  const activeUtsavsAtRC = await UtsavDb.findAll({
    where: { location: RESEARCH_CENTRE }
  });
  if (isBlockFromUtsav(blocked, activeUtsavsAtRC)) {
    throw new ApiError(400, 'Cannot change mode for Utsav auto-blocks');
  }

  const newMode = allow_waitlist !== undefined ? allow_waitlist : blocked.allow_waitlist === false;
  await blocked.update({
    allow_waitlist: newMode,
    updatedBy: req.user.username
  });

  req.log.info('toggle_rc_block_mode_success', { id, allow_waitlist: newMode });
  return res.status(200).send({
    message: `Switched block mode to ${newMode ? 'Waitlist Allowed' : 'Hard Block'}`,
    data: blocked
  });
};

export const occupancyReport = async (req, res) => {
  const { date } = req.query;
  if (date && !moment(date, 'YYYY-MM-DD', true).isValid()) {
    throw new ApiError(400, 'Invalid date format, must be YYYY-MM-DD');
  }
  const todayIST = moment().tz('Asia/Kolkata').format('YYYY-MM-DD');
  const targetDate = date || todayIST;

  req.log.info('occupancy_report_start', { targetDate });

  const rooms = await RoomBooking.findAll({
    attributes: [
      'bookingid',
      'roomtype',
      'roomno',
      'checkin',
      'checkout',
      'bookedBy',
      'status',
      'nights'
    ],
    include: [
      {
        model: CardDb,
        attributes: ['cardno', 'issuedto', 'mobno', 'center']
      }
    ],
    where: {
      [Op.or]: [
        {
          status: ROOM_STATUS_CHECKEDIN,
          checkin: { [Op.lte]: targetDate },
          // Stays covering the date (checkin <= date <= checkout). Only for
          // today, guests still checked in past their checkout are also in
          // the building, so today does not cap on checkout.
          ...(targetDate === todayIST ? {} : { checkout: { [Op.gte]: targetDate } })
        },
        // Departures on the date, and (for a past date) stays that ended
        // later: their status is "checkedout" today but they were in then.
        // A future date has no checked-out guests.
        ...(targetDate > todayIST
          ? []
          : [
              {
                status: ROOM_STATUS_CHECKEDOUT,
                ...(targetDate === todayIST
                  ? { checkout: targetDate }
                  : { checkin: { [Op.lte]: targetDate }, checkout: { [Op.gte]: targetDate } })
              }
            ]),
        {
          status: ROOM_STATUS_PENDING_CHECKIN,
          ...(targetDate > todayIST
            ? // Future date: expected stays (arriving today or later, covering the date)
              { checkin: { [Op.between]: [todayIST, targetDate] }, checkout: { [Op.gte]: targetDate } }
            : { checkin: targetDate })
        }
      ]
    }
  });

  const combined = rooms
    .filter(r => r.nights > 0 && r.checkin !== r.checkout && r.roomno && String(r.roomno).trim().toUpperCase() !== 'NA')
    .map(r => {
      const j = r.toJSON();
      // The admin UI compares checkin/checkout with string equality, so emit
      // plain YYYY-MM-DD (Asia/Kolkata) strings regardless of the raw DATEONLY
      // serialization.
      return {
        ...j,
        checkin: j.checkin ? moment(j.checkin).format('YYYY-MM-DD') : j.checkin,
        checkout: j.checkout ? moment(j.checkout).format('YYYY-MM-DD') : j.checkout,
        type: 'Room'
      };
    });

  combined.sort((a, b) => String(a.roomno).localeCompare(String(b.roomno), undefined, { numeric: true }));

  req.log.info('occupancy_report_success', { count: combined.length });
  return res.status(200).send({ message: 'Success', data: combined });
};

export const ReservationReport = async (req, res) => {
  const { start_date, end_date, statuses } = req.query;
  req.log.info('reservation_report_start', { start_date, end_date, statuses });

  // Pagination is optional: the admin report UI fetches the full result set,
  // so we only paginate when the caller explicitly provides a valid page_size.
  const page = parseInt(req.query.page) || req.body.page || 1;
  const rawPageSize = req.query.page_size || req.body.page_size;
  let pageSize = rawPageSize ? parseInt(rawPageSize) : null;
  if (pageSize !== null && (Number.isNaN(pageSize) || pageSize <= 0)) {
    req.log.warn('reservation_report_invalid_page_size', { page_size: rawPageSize });
    pageSize = null;
  }

  const reservations = await roomBookingReport(
    start_date,
    end_date,
    page,
    pageSize,
    statuses
  );

  req.log.info('reservation_report_success', { start_date, end_date, count: reservations.length });
  return res
    .status(200)
    .send({ message: 'Fetched room reservation report', data: reservations });
};

export const flatReservationReport = async (req, res) => {
  const { start_date, end_date, statuses } = req.query;
  req.log.info('flat_reservation_report_start', { start_date, end_date, statuses });

  // Handle if `statuses` is not provided or is a single value
  const statusArray = Array.isArray(statuses)
    ? statuses
    : statuses
      ? [statuses]
      : null;

  const whereClause = {
    [Sequelize.Op.or]: [
      { checkin: { [Sequelize.Op.between]: [start_date, end_date] } },
      { checkout: { [Sequelize.Op.between]: [start_date, end_date] } }
    ]
  };

  if (statusArray) {
    whereClause.status = { [Sequelize.Op.in]: statusArray };
  }

  let bookings = await FlatBooking.findAll({
    include: [
      {
        model: CardDb,
        attributes: ['cardno', 'issuedto', 'mobno', 'center'],
        required: true
      }
    ],
    attributes: [
      'bookingid',
      'flatno',
      'checkin',
      'checkout',
      'status',
      'nights',
      'hold_reason',
      'hold_reason_meta'
    ],
    where: whereClause,
    order: [['checkin', 'ASC']]
  });

  bookings = await attachLatestTransactions(bookings);

  req.log.info('flat_reservation_report_success', { start_date, end_date, count: bookings.length });
  return res
    .status(200)
    .send({ message: 'Fetched flat reservation report', data: bookings });
};

export const dayWiseGuestCountReport = async (req, res) => {
  const { start_date, end_date } = req.query;
  req.log.info('day_wise_guest_count_report_start', { start_date, end_date });

  const allDates = getDates(start_date, end_date);

  const data = [];

  for (let date of allDates) {
    // Get total confirmed bookings for this date
    const report = await RoomBooking.findOne({
      attributes: [
        [
          Sequelize.fn(
            'SUM',
            Sequelize.literal(`CASE WHEN roomtype = 'nac' THEN 1 ELSE 0 END`)
          ),
          'nac'
        ],
        [
          Sequelize.fn(
            'SUM',
            Sequelize.literal(`CASE WHEN roomtype = 'ac' THEN 1 ELSE 0 END`)
          ),
          'ac'
        ]
      ],
      where: {
        checkin: { [Sequelize.Op.lte]: date },
        checkout: { [Sequelize.Op.gt]: date },
        status: [
          ROOM_STATUS_PENDING_CHECKIN,
          ROOM_STATUS_CHECKEDIN,
          STATUS_PAYMENT_PENDING
        ]
      },
      raw: true
    });

    const acRooms = await findAllRoomsForDay(date, 'ac');
    const nacRooms = await findAllRoomsForDay(date, 'nac');

    data.push({
      date: date,
      ac: parseInt(report.ac) || 0,
      nac: parseInt(report.nac) || 0,
      ac_available: acRooms.length,
      nac_available: nacRooms.length
    });
  }

  req.log.info('day_wise_guest_count_report_success', { start_date, end_date, dateCount: data.length });
  return res.status(200).send({ message: 'Fetched daywise report', data });
};

async function roomBookingReport(startDate, endDate, page, pageSize, statuses) {
  const queryOptions = {
    include: [
      {
        model: CardDb,
        attributes: ['cardno', 'issuedto', 'mobno', 'center', 'credits'],
        required: true
      }
    ],
    attributes: [
      'bookingid',
      'roomno',
      'roomtype',
      'checkin',
      'checkout',
      'bookedBy',
      'status',
      'nights',
      'hold_reason',
      'hold_reason_meta'
    ],
    where: {
      status: statuses,
      [Sequelize.Op.or]: [
        { checkin: { [Sequelize.Op.between]: [startDate, endDate] } },
        { checkout: { [Sequelize.Op.between]: [startDate, endDate] } }
      ]
    },
    order: [['checkin', 'ASC']]
  };

  // Only apply limit/offset when the caller explicitly requested pagination.
  if (pageSize) {
    queryOptions.limit = pageSize;
    queryOptions.offset = ((page || 1) - 1) * pageSize;
  }

  const bookings = await RoomBooking.findAll(queryOptions);
  return attachLatestTransactions(bookings);
}

// Attach each booking's most recent transaction as a single-element
// `transactions` array (or []), matching the shape the admin report UI reads
// (`booking.transactions[0]`). Uses one batched query instead of Sequelize's
// per-row `separate: true` + `limit: 1` include, which fires one query per
// booking — the N+1 that exhausted the DB connection pool on large reports.
async function attachLatestTransactions(bookings) {
  const bookingIds = bookings.map((b) => b.bookingid);
  if (bookingIds.length === 0) return bookings;

  const txns = await Transactions.findAll({
    attributes: ['bookingid', 'status', 'description'],
    where: { bookingid: { [Op.in]: bookingIds } },
    order: [['createdAt', 'DESC']]
  });

  // Rows are newest-first, so the first row seen per booking is its latest.
  const latestByBooking = new Map();
  for (const txn of txns) {
    if (!latestByBooking.has(txn.bookingid)) {
      latestByBooking.set(txn.bookingid, {
        status: txn.status,
        description: txn.description
      });
    }
  }

  for (const booking of bookings) {
    const latest = latestByBooking.get(booking.bookingid);
    booking.setDataValue('transactions', latest ? [latest] : []);
  }

  return bookings;
}

// Locks the booking, then the guest's and the payer's cards, so two approvals at once
// cannot pay twice or spend the same credits. Cards are locked in the same sorted order
// as in the night limit check, so requests cannot block each other.
async function lockBookingWithCards(Model, bookingid, t) {
  const booking = await Model.findOne({
    where: { bookingid },
    transaction: t,
    lock: t.LOCK.UPDATE
  });
  if (!booking) return {};

  const payer = booking.bookedBy || booking.cardno;
  const cards = {};
  for (const cardno of [...new Set([booking.cardno, payer])].sort()) {
    cards[cardno] = await CardDb.findOne({
      where: { cardno },
      transaction: t,
      lock: t.LOCK.UPDATE
    });
  }
  booking.CardDb = cards[booking.cardno];
  return { booking, payerCard: cards[payer] };
}

export const updateBookingStatus = async (req, res) => {
  const { bookingid, status, description } = req.body;

  req.log.info('update_room_booking_status_start', { bookingid, status });

  const t = await database.transaction();
  req.transaction = t;

  const { booking, payerCard } = await lockBookingWithCards(RoomBooking, bookingid, t);
  if (!booking) {
    req.log.warn('update_room_booking_status_not_found', { bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  const originalStatus = booking.status;
  let newStatus = originalStatus;
  let rollingWarning = null;

  if (!status || status === originalStatus) {
    req.log.warn('update_room_booking_status_same_or_missing', { bookingid, status, originalStatus });
    throw new ApiError(400, 'Status is same as before or missing');
  }

  if (originalStatus === STATUS_ADMIN_CANCELLED) {
    req.log.warn('update_room_booking_status_already_cancelled', { bookingid });
    throw new ApiError(400, ERR_BOOKING_ALREADY_CANCELLED);
  }

  switch (status) {
    case STATUS_PAYMENT_PENDING: {
      if (originalStatus !== STATUS_WAITING) {
        throw new ApiError(400, 'Pending can only be set from waiting status');
      }

      const cardno = booking.bookedBy || booking.cardno;
      const card = payerCard;
      if (!card) throw new ApiError(404, ERR_CARD_NOT_FOUND);

      // Promotion commits these nights (excluded while waiting) → re-check the
      // cap for the occupant. Non-blocking: promotion proceeds; the warning is
      // returned in the success response.
      rollingWarning = await getPromotionCapWarning({
        booking,
        payerCardno: cardno,
        payerCard: card,
        t
      });

      const rate = booking.roomtype?.toLowerCase() === 'ac' ? AC_ROOM_PRICE : NAC_ROOM_PRICE;
      const baseAmount = rate * booking.nights;

      let discount = 0;
      let finalAmount = baseAmount;
      let txDescription = description || 'Payment pending for room booking';
      let txStatus = STATUS_PAYMENT_PENDING;

      let updatedCredits = card.credits || {};
      const currentRoomCredits = parseInt(updatedCredits.room || 0);

      if (currentRoomCredits > 0) {
        discount = Math.min(currentRoomCredits, baseAmount);
        finalAmount = baseAmount - discount;
        txDescription += ` | Credits used: ₹${discount}`;

        updatedCredits.room = currentRoomCredits - discount;

        await CardDb.update(
          { credits: updatedCredits },
          { where: { cardno }, transaction: t }
        );
      }

      if (finalAmount === 0) {
        newStatus = ROOM_STATUS_PENDING_CHECKIN;
        txStatus = STATUS_PAYMENT_COMPLETED;
      } else {
        newStatus = STATUS_PAYMENT_PENDING;
        txStatus = STATUS_CASH_PENDING;
      }

      await booking.update(
        {
          amount: finalAmount,
          status: newStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      await Transactions.create(
        {
          bookingid,
          cardno,
          category: TYPE_ROOM,
          amount: finalAmount,
          discount,
          razorpay_order_id: null,
          description: txDescription,
          status: txStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      break;
    }

    case ROOM_STATUS_PENDING_CHECKIN: {
      if (originalStatus !== STATUS_PAYMENT_PENDING) {
        throw new ApiError(
          400,
          'Can only mark pending checkin from payment pending'
        );
      }

      const tx = await Transactions.findOne({
        where: { bookingid },
        order: [['createdAt', 'DESC']],
        transaction: t
      });

      if (!tx) {
        throw new ApiError(400, ERR_TRANSACTION_NOT_FOUND);
      }

      await tx.update(
        {
          status: STATUS_PAYMENT_COMPLETED,
          updatedBy: req.user.username,
          description: description || tx.description
        },
        { transaction: t }
      );

      newStatus = ROOM_STATUS_PENDING_CHECKIN;
      await booking.update(
        {
          status: newStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      break;
    }

    case STATUS_ADMIN_CANCELLED: {
      if (![STATUS_WAITING, STATUS_PAYMENT_PENDING].includes(originalStatus)) {
        throw new ApiError(
          400,
          'Admin Cancelled allowed only from waiting or pending'
        );
      }

      const tx = await Transactions.findOne({
        where: { bookingid },
        order: [['createdAt', 'DESC']],
        transaction: t
      });

      if (
        tx &&
        ![
          STATUS_CREDITED,
          STATUS_CANCELLED,
          STATUS_ADMIN_CANCELLED,
          STATUS_PAYMENT_COMPLETED
        ].includes(tx.status)
      ) {
        await tx.update(
          {
            status: STATUS_ADMIN_CANCELLED,
            updatedBy: req.user.username,
            description: description || tx.description
          },
          { transaction: t }
        );
      }

      newStatus = STATUS_ADMIN_CANCELLED;

      await booking.update(
        {
          status: newStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      break;
    }

    case STATUS_WAITING:
      throw new ApiError(400, 'Cannot revert back to waiting');

    default:
      throw new ApiError(400, 'Invalid status provided');
  }

  switch (newStatus) {
    case STATUS_ADMIN_CANCELLED: {
      sendDualUserNotifications({
        primary: {
          token: booking.CardDb.token,
          title: 'Raj Sharan Cancelled',
          body: 'Your room booking has been cancelled by admin.'
        },
        bookedBy: booking.bookedBy && {
          cardno: booking.bookedBy,
          title: 'Raj Sharan Cancelled',
          body: `Stay for ${booking.CardDb.issuedto.split(' ')[0]
            } has been cancelled by admin.`
        },
        screen: '/bookings'
      });
      break;
    }
    case STATUS_PAYMENT_PENDING: {
      sendDualUserNotifications({
        primary: {
          token: booking.CardDb.token,
          title: 'Raj Sharan booking status update',
          body: 'Raj Sharan status has been updated to payment pending. Please complete payment within 24 hours.'
        },
        bookedBy: booking.bookedBy && {
          cardno: booking.bookedBy,
          title: 'Raj Sharan booking status update',
          body: `Payment is required for stay of ${booking.CardDb.issuedto.split(' ')[0]
            }. Please complete payment within 24 hours.`
        },
        screen: '/bookings'
      });
      break;
    }
    case ROOM_STATUS_PENDING_CHECKIN: {
      sendDualUserNotifications({
        primary: {
          token: booking.CardDb.token,
          title: 'Raj Sharan booking confirmed',
          body: 'Your room booking has been confirmed and is ready for check-in.'
        },
        bookedBy: booking.bookedBy && {
          cardno: booking.bookedBy,
          title: 'Raj Sharan booking confirmed',
          body: `Room booking for ${booking.CardDb.issuedto.split(' ')[0]
            } has been confirmed by admin.`
        },
        screen: '/bookings'
      });
      break;
    }
    default:
      break;
  }

  await t.commit();
  req.log.info('update_room_booking_status_transition', { bookingid, fromStatus: originalStatus, toStatus: newStatus });

  try {
    await sendRoomStatusChangeWhatsApp(booking, originalStatus, { updatedBy: req.user.username });
  } catch (waErr) {
    req.log.error("Error sending room status update WhatsApp:", waErr);
  }

  return res.status(200).send(
    withWarning({ message: MSG_UPDATE_SUCCESSFUL }, rollingWarning)
  );
};

export async function findAllRoomsForDay(date, room_type, gender) {
  // Step 1: Determine which roomnos are booked (pending checkin or checkedin)
  const bookings = await RoomBooking.findAll({
    attributes: ['roomno'],
    where: {
      [Sequelize.Op.and]: [
        { checkin: { [Sequelize.Op.lte]: date } },
        { checkout: { [Sequelize.Op.gt]: date } } // i.e., date ∈ [checkin, checkout)
      ],
      status: {
        [Sequelize.Op.in]: [
          ROOM_STATUS_PENDING_CHECKIN,
          ROOM_STATUS_CHECKEDIN,
          STATUS_PAYMENT_PENDING
        ]
      }
    }
  });

  const bookedRoomNos = bookings.map((b) => b.roomno);
  const blockedRoomNos = await fetchBlockedRoomnos(date, date);

  // Step 2: Get available rooms from roomdb excluding booked ones
  return RoomDb.findAll({
    where: {
      roomtype: room_type,
      roomstatus: ROOM_STATUS_AVAILABLE,
      roomno: {
        [Sequelize.Op.notIn]: [...bookedRoomNos, ...blockedRoomNos]
      },
      ...(gender && { gender })
    },
    order: [
      Sequelize.literal(
        `CAST(SUBSTRING(roomno, 1, LENGTH(roomno) - 1) AS UNSIGNED)`
      ),
      Sequelize.literal(`SUBSTRING(roomno, LENGTH(roomno))`)
    ]
  });
}

export const guestsByDateAndRoomtype = async (req, res) => {
  const { date, roomtype } = req.query;
  req.log.info('guests_by_date_and_roomtype_start', { date, roomtype });

  const guests = await RoomBooking.findAll({
    where: {
      roomtype,
      checkin: { [Sequelize.Op.lte]: date },
      checkout: { [Sequelize.Op.gt]: date },
      status: [
        ROOM_STATUS_PENDING_CHECKIN,
        ROOM_STATUS_CHECKEDIN,
        STATUS_PAYMENT_PENDING
      ]
    },
    include: [
      {
        model: CardDb,
        attributes: ['cardno', 'issuedto', 'mobno', 'gender', 'center']
      }
    ],
    order: [['roomno', 'ASC']]
  });

  req.log.info('guests_by_date_and_roomtype_success', { date, roomtype, count: guests.length });
  return res
    .status(200)
    .send({ message: 'Fetched guests for the day', data: guests });
};

export async function findAllRoomsUnfiltered(room_type, gender) {
  const genderCondition = Array.isArray(gender)
    ? { [Sequelize.Op.in]: gender }
    : gender;

  return RoomDb.findAll({
    where: {
      roomno: {
        [Sequelize.Op.notLike]: 'NA%',
        [Sequelize.Op.notLike]: 'WL%'
      },
      roomstatus: ROOM_STATUS_AVAILABLE,
      roomtype: room_type,
      ...(gender && { gender: genderCondition })
    },
    order: [
      Sequelize.literal(
        `CAST(SUBSTRING(roomno, 1, LENGTH(roomno) - 1) AS UNSIGNED)`
      ),
      Sequelize.literal(`SUBSTRING(roomno, LENGTH(roomno))`)
    ]
  });
}

export const updateFlatBookingStatus = async (req, res) => {
  const { bookingid, status, description } = req.body;

  req.log.info('update_flat_booking_status_start', { bookingid, status });

  const t = await database.transaction();
  req.transaction = t;

  const { booking, payerCard } = await lockBookingWithCards(FlatBooking, bookingid, t);
  if (!booking) {
    req.log.warn('update_flat_booking_status_not_found', { bookingid });
    throw new ApiError(404, ERR_BOOKING_NOT_FOUND);
  }

  const originalStatus = booking.status;
  let newStatus = originalStatus;
  let rollingWarning = null;

  if (!status || status === originalStatus) {
    req.log.warn('update_flat_booking_status_same_or_missing', { bookingid, status, originalStatus });
    throw new ApiError(400, 'Status is same as before or missing');
  }

  if (originalStatus === STATUS_ADMIN_CANCELLED) {
    req.log.warn('update_flat_booking_status_already_cancelled', { bookingid });
    throw new ApiError(400, ERR_BOOKING_ALREADY_CANCELLED);
  }

  switch (status) {
    case STATUS_PAYMENT_PENDING: {
      if (originalStatus !== STATUS_WAITING) {
        throw new ApiError(400, 'Pending can only be set from waiting status');
      }

      const cardno = booking.bookedBy || booking.cardno;
      const card = payerCard;
      if (!card) throw new ApiError(404, ERR_CARD_NOT_FOUND);

      // Promotion commits these nights (excluded while waiting) → re-check the
      // cap for the occupant. Non-blocking: promotion proceeds; the warning is
      // returned in the success response.
      rollingWarning = await getPromotionCapWarning({
        booking,
        payerCardno: cardno,
        payerCard: card,
        t
      });

      const rate = NAC_ROOM_PRICE; // a flat night costs the Non-AC room rate
      const ownFlat = await isMumukshuFlatOwner(booking.cardno, booking.flatno, t);
      const baseAmount = ownFlat ? 0 : rate * booking.nights;

      let discount = 0;
      let finalAmount = baseAmount;
      let txDescription = description || 'Payment pending for flat booking';
      let txStatus = STATUS_PAYMENT_PENDING;

      let updatedCredits = card.credits || {};
      const currentFlatCredits = parseInt(updatedCredits.room || 0);

      if (currentFlatCredits > 0) {
        discount = Math.min(currentFlatCredits, baseAmount);
        finalAmount = baseAmount - discount;
        txDescription += ` | Credits used: ₹${discount}`;
        updatedCredits.room = currentFlatCredits - discount;

        await CardDb.update(
          { credits: updatedCredits },
          { where: { cardno }, transaction: t }
        );
      }

      if (finalAmount === 0) {
        newStatus = ROOM_STATUS_PENDING_CHECKIN;
        txStatus = STATUS_PAYMENT_COMPLETED;
      } else {
        newStatus = STATUS_PAYMENT_PENDING;
        txStatus = STATUS_CASH_PENDING;
      }

      await booking.update(
        {
          amount: finalAmount,
          status: newStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      await Transactions.create(
        {
          bookingid,
          cardno,
          category: TYPE_FLAT,
          amount: finalAmount,
          discount,
          razorpay_order_id: null,
          description: txDescription,
          status: txStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      break;
    }

    case ROOM_STATUS_PENDING_CHECKIN: {
      if (originalStatus !== STATUS_PAYMENT_PENDING) {
        throw new ApiError(
          400,
          'Can only mark pending checkin from payment pending'
        );
      }

      const tx = await Transactions.findOne({
        where: { bookingid },
        order: [['createdAt', 'DESC']],
        transaction: t
      });

      if (!tx) {
        throw new ApiError(400, ERR_TRANSACTION_NOT_FOUND);
      }

      await tx.update(
        {
          status: STATUS_PAYMENT_COMPLETED,
          updatedBy: req.user.username,
          description: description || tx.description
        },
        { transaction: t }
      );

      newStatus = ROOM_STATUS_PENDING_CHECKIN;
      await booking.update(
        {
          status: newStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      break;
    }

    case STATUS_ADMIN_CANCELLED: {
      if (![STATUS_WAITING, STATUS_PAYMENT_PENDING].includes(originalStatus)) {
        throw new ApiError(
          400,
          'Admin Cancelled allowed only from waiting or pending'
        );
      }

      const tx = await Transactions.findOne({
        where: { bookingid },
        order: [['createdAt', 'DESC']],
        transaction: t
      });

      if (
        tx &&
        ![
          STATUS_CREDITED,
          STATUS_CANCELLED,
          STATUS_ADMIN_CANCELLED,
          STATUS_PAYMENT_COMPLETED
        ].includes(tx.status)
      ) {
        await tx.update(
          {
            status: STATUS_ADMIN_CANCELLED,
            updatedBy: req.user.username,
            description: description || tx.description
          },
          { transaction: t }
        );
      }

      newStatus = STATUS_ADMIN_CANCELLED;

      await booking.update(
        {
          status: newStatus,
          updatedBy: req.user.username
        },
        { transaction: t }
      );

      break;
    }

    case STATUS_WAITING:
      throw new ApiError(400, 'Cannot revert back to waiting');

    default:
      throw new ApiError(400, 'Invalid status provided');
  }

  switch (newStatus) {
    case STATUS_ADMIN_CANCELLED: {
      sendDualUserNotifications({
        primary: {
          token: booking.CardDb.token,
          title: 'Flat Booking Cancelled',
          body: 'Your flat booking has been cancelled by admin.'
        },
        bookedBy: booking.bookedBy && {
          cardno: booking.bookedBy,
          title: 'Flat Booking Cancelled by Admin',
          body: `Flat booking for ${booking.CardDb.issuedto.split(' ')[0]
            } has been cancelled by admin.`
        },
        screen: '/bookings'
      });
      break;
    }
    case STATUS_PAYMENT_PENDING: {
      sendDualUserNotifications({
        primary: {
          token: booking.CardDb.token,
          title: 'Flat Booking status update',
          body: 'Flat booking status has been updated to payment pending. Please complete payment within 24 hours.'
        },
        bookedBy: booking.bookedBy && {
          cardno: booking.bookedBy,
          title: 'Flat Booking status update',
          body: `Payment is required for stay of ${booking.CardDb.issuedto.split(' ')[0]
            }. Please complete payment within 24 hours.`
        },
        screen: '/bookings'
      });
      break;
    }
    case ROOM_STATUS_PENDING_CHECKIN: {
      sendDualUserNotifications({
        primary: {
          token: booking.CardDb.token,
          title: 'Flat Booking confirmed',
          body: 'Your flat booking has been confirmed and is ready for check-in.'
        },
        bookedBy: booking.bookedBy && {
          cardno: booking.bookedBy,
          title: 'Flat Booking confirmed',
          body: `Flat booking for ${booking.CardDb.issuedto.split(' ')[0]
            } has been confirmed and is ready for check-in.`
        },
        screen: '/bookings'
      });
      break;
    }
    default:
      break;
  }

  await t.commit();
  req.log.info('update_flat_booking_status_transition', { bookingid, fromStatus: originalStatus, toStatus: newStatus });

  try {
    await sendFlatStatusChangeWhatsApp(booking, originalStatus, { updatedBy: req.user.username });
  } catch (waErr) {
    req.log.error('Error sending flat booking update status WhatsApp:', waErr);
  }

  return res.status(200).send(
    withWarning({ message: MSG_UPDATE_SUCCESSFUL }, rollingWarning)
  );
};


export const fetchLateCheckoutFees = async (req, res) => {
  const { payment_type } = req.query;
  req.log.info('fetch_late_checkout_fees_start', { payment_type });

  if (payment_type === 'overdue_checkouts') {
    const nowIST = moment().tz('Asia/Kolkata');
    const today = nowIST.format('YYYY-MM-DD');
    const nowTime = nowIST.format('HH:mm:ss');
    const isPastDeadline = nowTime > CHECKOUT_DEADLINE;

    // Overdue condition:
    // Past checkout date is always overdue.
    // If today is checkout date and past 11:00:00 AM, it's overdue today.
    const overdueCondition = isPastDeadline
      ? { checkout: { [Sequelize.Op.lte]: today } }
      : { checkout: { [Sequelize.Op.lt]: today } };

    const [overdueRooms, overdueFlats] = await Promise.all([
      RoomBooking.findAll({
        where: {
          status: ROOM_STATUS_CHECKEDIN,
          ...overdueCondition
        },
        include: [
          {
            model: CardDb,
            attributes: ['cardno', 'issuedto', 'mobno']
          }
        ],
        order: [['checkout', 'ASC']]
      }),
      FlatBooking.findAll({
        where: {
          status: ROOM_STATUS_CHECKEDIN,
          ...overdueCondition
        },
        include: [
          {
            model: CardDb,
            attributes: ['cardno', 'issuedto', 'mobno']
          }
        ],
        order: [['checkout', 'ASC']]
      })
    ]);

    const formattedRooms = overdueRooms.map((rb) => {
      const isToday = rb.checkout === today;
      const isHalfDay = nowTime <= LATE_CHECKOUT_HALF;
      // Day visits (nights < 1) are never charged a late fee per handleSameDayCheckout
      const estLateFee = (isToday && rb.nights >= 1) ? calcLateCheckoutFee(rb.roomtype, isHalfDay) : null;
      const daysOverdue = moment(today).diff(moment(rb.checkout), 'days');

      return {
        id: null,
        amount: estLateFee,
        est_late_fee: estLateFee,
        days_overdue: Math.max(0, daysOverdue),
        bookingid: rb.bookingid,
        roomno: rb.roomno || '—',
        roomtype: rb.roomtype || '—',
        checkin: rb.checkin,
        checkout: rb.checkout,
        nights: rb.nights,
        guest_name: rb.CardDb?.issuedto || '—',
        mobile: rb.CardDb?.mobno || '—',
        is_flat: false,
        is_overdue: true
      };
    });

    const formattedFlats = overdueFlats.map((fb) => {
      const daysOverdue = moment(today).diff(moment(fb.checkout), 'days');

      return {
        id: null,
        amount: null,
        est_late_fee: null,
        days_overdue: Math.max(0, daysOverdue),
        bookingid: fb.bookingid,
        roomno: fb.flatno ? `Flat ${fb.flatno}` : 'Flat',
        roomtype: 'Flat',
        checkin: fb.checkin,
        checkout: fb.checkout,
        nights: fb.nights,
        guest_name: fb.CardDb?.issuedto || '—',
        mobile: fb.CardDb?.mobno || '—',
        is_flat: true,
        is_overdue: true
      };
    });

    const combined = [...formattedRooms, ...formattedFlats].sort((a, b) =>
      String(a.checkout).localeCompare(String(b.checkout))
    );

    req.log.info('fetch_overdue_checkouts_success', { count: combined.length });
    return res.status(200).json({
      success: true,
      data: combined,
      meta: {
        count: combined.length,
        payment_type
      }
    });
  }

  const statusMap = {
    payment_pending: ['cash pending'],
    payment_done: ['completed'],
    fees_revoked: ['admin cancelled']
  };

  const statuses = statusMap[payment_type];

  if (!statuses) {
    req.log.warn('fetch_late_checkout_fees_invalid_payment_type', { payment_type });
    return res.status(400).json({
      success: false,
      message: `Invalid payment_type: ${payment_type}`
    });
  }

  try {
    const rows = await sequelize.query(
      `
      SELECT
        t.id,
        t.amount,

        /* which booking id we finally used */
        COALESCE(
          rb_from_desc.bookingid,
          rb_from_txn.bookingid
        ) AS bookingid,

        COALESCE(
          rb_from_desc.roomno,
          rb_from_txn.roomno
        ) AS roomno,

        COALESCE(
          rb_from_desc.roomtype,
          rb_from_txn.roomtype
        ) AS roomtype,

        COALESCE(
          rb_from_desc.checkin,
          rb_from_txn.checkin
        ) AS checkin,

        COALESCE(
          rb_from_desc.checkout,
          rb_from_txn.checkout
        ) AS checkout,

        c.issuedto AS guest_name,
        c.mobno    AS mobile

      FROM transactions t

      /* 🔹 Join using bookingid FROM DESCRIPTION (newer data) */
      LEFT JOIN room_booking rb_from_desc
  ON rb_from_desc.bookingid =
     CASE
       WHEN t.description LIKE 'Late checkout fee for booking %'
       THEN SUBSTRING_INDEX(
              SUBSTRING_INDEX(t.description, 'booking ', -1),
              ' ',
              1
            )
       ELSE NULL
     END

      /* 🔹 Join using transaction.bookingid (legacy data) */
      LEFT JOIN room_booking rb_from_txn
        ON rb_from_txn.bookingid = t.bookingid

      /* card from whichever booking we got */
      LEFT JOIN card_db c
        ON c.cardno = COALESCE(
          rb_from_desc.cardno,
          rb_from_txn.cardno
        )

      WHERE (t.amt_type = :lateCheckoutType OR t.description LIKE 'Late checkout fee for booking %')
        AND t.status IN (:statuses)

      ORDER BY t.createdAt DESC
      `,
      {
        replacements: { statuses, lateCheckoutType: AMT_TYPE_LATE_CHECKOUT_ROOM },
        type: QueryTypes.SELECT
      }
    );

    const data = rows.map(row => {
      let nights = null;
      if (row.checkin && row.checkout) {
        nights =
          (new Date(row.checkout) - new Date(row.checkin)) /
          (1000 * 60 * 60 * 24);
      }

      return {
        id: row.id,
        amount: row.amount,
        bookingid: row.bookingid || '—',

        guest_name: row.guest_name || '—',
        mobile: row.mobile || '—',

        roomno: row.roomno || '—',
        roomtype: row.roomtype || '—',
        nights,
        checkin: row.checkin,
        checkout: row.checkout
      };
    });

    req.log.info('fetch_late_checkout_fees_success', { payment_type, count: data.length });
    res.json({
      success: true,
      data,
      meta: {
        count: data.length,
        payment_type
      }
    });
  } catch (error) {
    req.log.error('fetch_late_checkout_fees_error', { payment_type, error: error.message });
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};


export const revokeLateCheckoutFee = async (req, res) => {
  const { transactionId, status } = req.body;
  req.log.info('revoke_late_checkout_fee_start', { transactionId, status });

  try {
    const result = await Transactions.update(
      { status },
      { where: { id: transactionId } }
    );

    if (result[0] === 0) {
      req.log.warn('revoke_late_checkout_fee_not_found', { transactionId });
      return res.status(404).json({
        success: false,
        message: 'Transaction not found or already updated'
      });
    }

    if (status === STATUS_ADMIN_CANCELLED) {
      try {
        const txn = await Transactions.findByPk(transactionId);
        if (txn) {
          await sendLateCheckoutFeeWaivedWhatsApp(txn);
        }
      } catch (waErr) {
        req.log.error('Error sending late checkout fee waived WhatsApp:', waErr);
      }
    }

    req.log.info('revoke_late_checkout_fee_success', { transactionId, status });
    res.json({ success: true, message: 'Transaction updated successfully' });
  } catch (error) {
    req.log.error('revoke_late_checkout_fee_error', { transactionId, error: error.message });
    res.status(500).json({ success: false, message: error.message });
  }
};

export const bulkRoomBooking = async (req, res) => {
  const { checkin_date, checkout_date, floor_pref, bookings } = req.body;
  req.log.info('bulk_room_booking_start', { checkin_date, checkout_date, floor_pref, count: bookings ? bookings.length : 0 });

  if (!checkin_date || !checkout_date) {
    throw new ApiError(400, 'Check-in and Check-out dates are required');
  }
  if (
    !moment(checkin_date, 'YYYY-MM-DD', true).isValid() ||
    !moment(checkout_date, 'YYYY-MM-DD', true).isValid() ||
    checkin_date >= checkout_date
  ) {
    throw new ApiError(400, ERR_INVALID_DATE);
  }
  if (!bookings || !Array.isArray(bookings) || bookings.length === 0) {
    throw new ApiError(400, 'Bookings array is required and cannot be empty');
  }
  if (floor_pref && !['SC', 'ground', '1st'].includes(floor_pref)) {
    throw new ApiError(400, 'Invalid floor preference');
  }

  const submittedCardnos = bookings.map((booking) => String(booking?.cardno || '').trim());
  const duplicateCardnos = submittedCardnos.filter(
    (cardno, index) => cardno && submittedCardnos.indexOf(cardno) !== index
  );
  if (duplicateCardnos.length > 0) {
    throw new ApiError(400, `Duplicate card number in bulk booking: ${duplicateCardnos[0]}`);
  }

  if (submittedCardnos.some((cardno) => !cardno)) {
    throw new ApiError(400, 'Card number is required for each booking row');
  }

  const nights = await calculateNights(checkin_date, checkout_date);
  const t = await database.transaction();
  req.transaction = t;

  const excludeRooms = [];
  const results = [];

  const cardsByNo = new Map();
  for (const cardno of [...submittedCardnos].sort()) {
    const card = await CardDb.findOne({
      where: { cardno },
      transaction: t,
      lock: t.LOCK.UPDATE
    });
    if (!card) {
      throw new ApiError(400, `Card not found for card number: ${cardno}`);
    }
    cardsByNo.set(cardno, card);
  }

  const priorityList = await getPriorityOrderForMonth(checkin_date, t);

  const capByCard = await checkRollingWindowLimitForCards(
    [...cardsByNo.values()],
    checkin_date,
    checkout_date,
    t
  );

  const overlapByCard = await getOverlappingRoomBookings(checkin_date, checkout_date, [...cardsByNo.keys()], t);

  const notify = [];
  for (const b of bookings) {
    const cardno = String(b.cardno || '').trim();
    const card = cardsByNo.get(cardno);

    const roomType = String(b.room_type || 'nac').trim().toLowerCase();
    if (!['nac', 'ac'].includes(roomType)) {
      throw new ApiError(400, `Invalid room_type '${b.room_type}' for card ${cardno}`);
    }

    if (overlapByCard[String(card.cardno)]?.length > 0) {
      throw new ApiError(400, `Guest ${card.issuedto} (${card.cardno}) already has an active booking for these dates.`);
    }
    if (await checkFlatAlreadyBooked(checkin_date, checkout_date, card.cardno)) {
      throw new ApiError(400, `Guest ${card.issuedto} (${card.cardno}) already has a flat booked for these dates.`);
    }

    let bookingResult;
    try {
      bookingResult = await createRoomBooking(
        card.cardno,
        checkin_date,
        checkout_date,
        nights,
        roomType,
        card.gender,
        floor_pref || null,
        card,
        t,
        { cashAllowed: true, excludeRooms, priorityList }
      );
    } catch (err) {
      if (err?.message === ERR_ROOM_NO_BED_AVAILABLE) {
        throw new ApiError(400, `No room available for guest ${card.issuedto} (${card.cardno})`);
      }
      throw err;
    }

    const roomno = bookingResult.bookedRoomNo || 'NA';
    const isWaiting = roomno === 'NA';
    const cap = capByCard.get(card.cardno);
    const row = {
      cardno: card.cardno,
      name: card.issuedto,
      roomno,
      status: isWaiting ? STATUS_WAITING : 'booked',
      payment: isWaiting
        ? null
        : bookingResult.discountedAmount === 0
          ? 'paid with credits'
          : 'pay at centre'
    };
    if (cap && cap.exceeds) {
      row.warning = { message: MSG_ROLLING_WINDOW_ADMIN_WARNING, windowNights: cap.windowNights };
    }
    results.push(row);
    notify.push({
      card,
      isWaiting,
      bookingId: bookingResult.bookingId
    });
  }

  await t.commit();

  for (const { card, isWaiting, bookingId } of notify) {
    if (bookingId != null) {
      sendUnifiedEmail(
        card.cardno,
        { [TYPE_ROOM]: [bookingId] },
        card,
        isWaiting ? BOOKING_STATUS_PENDING : STATUS_CONFIRMED,
        'unifiedBookingEmail',
        false
      ).catch((err) =>
        req.log.error('bulk_room_booking_email_failed', {
          cardno: card.cardno,
          bookingId,
          error: err.message
        })
      );
    }
    sendDualUserNotifications({
      primary: {
        token: card.token,
        title: isWaiting ? 'Raj Sharan Booking Waitlisted' : 'Raj Sharan Booking by Admin',
        body: isWaiting
          ? 'Your stay from ' + moment(checkin_date).format('Do MMM, YYYY') + ' to ' +
            moment(checkout_date).format('Do MMM, YYYY') +
            ' is on the waiting list. You will be notified once it is confirmed.'
          : 'Your stay has been booked from ' + moment(checkin_date).format('Do MMM, YYYY') +
            ' to ' + moment(checkout_date).format('Do MMM, YYYY') + ' by admin.'
      },
      screen: '/bookings'
    });
  }
  req.log.info('bulk_room_booking_success', { count: results.length });
  return res.status(201).send({
    message: `Successfully booked rooms for ${results.length} guests`,
    data: results,
    warning: results.some((r) => r.warning)
      ? { message: MSG_ROLLING_WINDOW_ADMIN_WARNING, count: results.filter((r) => r.warning).length }
      : undefined
  });
};

export const getAllocationPriorities = async (req, res) => {
  const priorities = await RoomAllocationPriority.findAll({
    order: [
      Sequelize.literal(`CASE WHEN month IS NULL THEN 0 ELSE month END ASC`)
    ]
  });
  return res.status(200).send({ data: priorities });
};

const parseAllocationMonth = (month) => {
  if (month === null || month === undefined || month === '' || month === 'default' || month === 'null') {
    return null;
  }
  const value = typeof month === 'string' && /^\d+$/.test(month.trim()) ? Number(month) : month;
  if (!Number.isInteger(value) || value < 1 || value > 12) {
    throw new ApiError(400, 'month must be a whole number from 1 to 12, or empty for the global default');
  }
  return value;
};

export const updateAllocationPriority = async (req, res) => {
  const { month, priority_order } = req.body;
  const monthVal = parseAllocationMonth(month);

  if (!priority_order || typeof priority_order !== 'string') {
    throw new ApiError(400, 'priority_order string is required');
  }

  const tokens = priority_order.split(',').map((s) => s.trim()).filter(Boolean);
  if (
    tokens.length !== ROOM_ZONES.length ||
    new Set(tokens).size !== tokens.length ||
    tokens.some((x) => !ROOM_ZONES.includes(x))
  ) {
    throw new ApiError(
      400,
      `priority_order must be a comma-separated list of distinct values from: ${ROOM_ZONES.join(', ')}`
    );
  }
  const cleanPriorityOrder = tokens.join(',');

  const updatedBy = req.user?.username || 'ADMIN';

  let record = await RoomAllocationPriority.findOne({ where: { month: monthVal }, order: [['id', 'ASC']] });
  if (!record) {
    try {
      record = await RoomAllocationPriority.create({ month: monthVal, priority_order: cleanPriorityOrder, updatedBy });
    } catch (err) {
      if (err?.name !== 'SequelizeUniqueConstraintError') throw err;
      record = await RoomAllocationPriority.findOne({ where: { month: monthVal }, order: [['id', 'ASC']] });
      await record.update({ priority_order: cleanPriorityOrder, updatedBy });
    }
  } else {
    await record.update({ priority_order: cleanPriorityOrder, updatedBy });
  }

  return res.status(200).send({
    message: `Allocation priority for ${monthVal === null ? 'Global Default' : 'Month ' + monthVal} updated successfully`,
    data: record
  });
};

export const deleteAllocationPriority = async (req, res) => {
  const { month } = req.params;
  const monthVal = parseAllocationMonth(month);

  const record = await RoomAllocationPriority.findOne({
    where: { month: monthVal },
    order: [['id', 'ASC']]
  });

  if (!record) {
    throw new ApiError(404, 'Allocation priority rule not found');
  }

  await record.destroy();
  return res.status(200).send({ message: 'Allocation priority rule removed successfully' });
};

const todayInIndia = () => moment().tz('Asia/Kolkata').format('YYYY-MM-DD');

const BED_ROOMNO = /^[0-9]+[a-zA-Z]$/;
const baseRoomNo = (roomno) => (BED_ROOMNO.test(roomno) ? roomno.slice(0, -1) : roomno);
const isBedOf = (base, roomno) => /^[a-zA-Z]?$/.test(roomno.slice(base.length));

const syncRoomBlockedFlag = async (roomnos, username, transaction) => {
  const uniqueRoomnos = [...new Set(roomnos)].filter(Boolean);
  if (uniqueRoomnos.length === 0) return;

  const stillBlocked = await RoomBlock.findAll({
    where: { roomno: { [Op.in]: uniqueRoomnos }, status: ROOM_BLOCK_ACTIVE, end_date: null },
    attributes: ['roomno'],
    transaction
  });
  const stillBlockedSet = new Set(stillBlocked.map((b) => b.roomno));
  const toClear = uniqueRoomnos.filter((roomno) => !stillBlockedSet.has(roomno));
  if (toClear.length === 0) return;

  await RoomDb.update(
    { roomstatus: ROOM_STATUS_AVAILABLE, updatedBy: username },
    {
      where: { roomno: { [Op.in]: toClear }, roomstatus: ROOM_BLOCKED },
      transaction
    }
  );
};

export const createRoomBlock = async (req, res) => {
  const { roomno, roomnos, start_date, end_date, reason, blockAllBeds = true } = req.body;
  const targetRoomNos = roomnos || roomno;
  req.log.info('create_room_block_start', { roomno, roomnos, start_date, end_date, blockAllBeds });

  if (!targetRoomNos || !start_date) {
    throw new ApiError(400, 'roomno/roomnos and start_date are required');
  }
  if (!moment(start_date, 'YYYY-MM-DD', true).isValid()) {
    throw new ApiError(400, 'Invalid start_date format, must be YYYY-MM-DD');
  }
  if (end_date && !moment(end_date, 'YYYY-MM-DD', true).isValid()) {
    throw new ApiError(400, 'Invalid end_date format, must be YYYY-MM-DD');
  }
  if (end_date && end_date < start_date) {
    throw new ApiError(400, 'end_date must be on or after start_date');
  }
  const today = todayInIndia();
  const effectiveEndDate = end_date || null;
  if (!effectiveEndDate && start_date > today) {
    throw new ApiError(400, 'Permanent blocks must start today or earlier; use an end_date for scheduled blocks');
  }

  let roomsToBlock = [];
  if (Array.isArray(targetRoomNos)) {
    const rooms = await RoomDb.findAll({
      attributes: ['roomno'],
      where: { roomno: { [Op.in]: targetRoomNos } }
    });
    const foundRoomNos = new Set(rooms.map((r) => r.roomno));
    const unknownRoomNos = targetRoomNos.filter((r) => !foundRoomNos.has(r));
    if (unknownRoomNos.length > 0) {
      throw new ApiError(400, `${ERR_ROOM_NOT_FOUND}: ${unknownRoomNos.join(', ')}`);
    }
    roomsToBlock = rooms;
  } else if (blockAllBeds) {
    const base = baseRoomNo(targetRoomNos);
    const rooms = await RoomDb.findAll({
      attributes: ['roomno'],
      where: { roomno: { [Op.like]: `${base}%` } }
    });
    roomsToBlock = rooms.filter((r) => isBedOf(base, r.roomno));
  } else {
    const room = await RoomDb.findOne({
      attributes: ['roomno'],
      where: { roomno: targetRoomNos }
    });
    if (room) roomsToBlock = [room];
  }

  if (roomsToBlock.length === 0) {
    throw new ApiError(400, ERR_ROOM_NOT_FOUND);
  }

  const t = await database.transaction();
  req.transaction = t;

  await RoomDb.findAll({
    attributes: ['roomno'],
    where: { roomno: { [Op.in]: roomsToBlock.map((r) => r.roomno) } },
    transaction: t,
    lock: t.LOCK.UPDATE
  });

  const windowEnd = effectiveEndDate || '9999-12-31';

  const overlappingBookings = await RoomBooking.findAll({
    attributes: ['roomno', 'cardno', 'checkin', 'checkout'],
    where: {
      roomno: { [Op.in]: roomsToBlock.map(r => r.roomno) },
      status: { [Op.notIn]: [STATUS_CANCELLED, STATUS_ADMIN_CANCELLED] },
      checkin: { [Op.lte]: windowEnd },
      checkout: { [Op.gt]: start_date }
    },
    transaction: t
  });
  let warning = null;
  if (overlappingBookings.length > 0) {
    const sample = overlappingBookings.slice(0, 3).map(b => `${b.roomno} (${b.checkin} to ${b.checkout})`).join(', ');
    warning = `Existing booking(s) found in date range for: ${sample}${overlappingBookings.length > 3 ? ` (+${overlappingBookings.length - 3} more)` : ''}`;
  }

  const existingBlocks = await RoomBlock.findAll({
    attributes: ['roomno'],
    where: {
      roomno: { [Op.in]: roomsToBlock.map((r) => r.roomno) },
      status: ROOM_BLOCK_ACTIVE,
      end_date: effectiveEndDate,
      ...(effectiveEndDate !== null && { start_date })
    },
    transaction: t
  });
  const alreadyBlocked = new Set(existingBlocks.map((b) => b.roomno));

  const createdBlocks = [];
  for (const r of roomsToBlock) {
    if (alreadyBlocked.has(r.roomno)) continue;

    const blockRecord = await RoomBlock.create(
      {
        roomno: r.roomno,
        start_date,
        end_date: effectiveEndDate,
        reason: reason || null,
        status: ROOM_BLOCK_ACTIVE,
        createdBy: req.user.username,
        updatedBy: req.user.username
      },
      { transaction: t }
    );
    createdBlocks.push(blockRecord);
  }

  if (effectiveEndDate === null && createdBlocks.length > 0) {
    await RoomDb.update(
      { roomstatus: ROOM_BLOCKED, updatedBy: req.user.username },
      { where: { roomno: { [Op.in]: createdBlocks.map((b) => b.roomno) } }, transaction: t }
    );
  }

  await t.commit();
  req.log.info('create_room_block_success', { count: createdBlocks.length });
  return res.status(200).send({
    message: `Successfully blocked ${createdBlocks.length} beds`,
    data: createdBlocks,
    warning: warning || undefined
  });
};

export const cancelRoomBlock = async (req, res) => {
  const { id } = req.params;
  const cancelAllBeds = req.body?.cancelAllBeds ?? (req.query?.allBeds === 'true' || req.query?.cancelAllBeds === 'true');
  req.log.info('cancel_room_block_start', { id, cancelAllBeds });

  const block = await RoomBlock.findByPk(id);
  if (!block || block.status !== ROOM_BLOCK_ACTIVE) {
    throw new ApiError(404, 'Active room block not found');
  }

  let blocks = [block];
  if (cancelAllBeds) {
    const base = baseRoomNo(block.roomno);
    const sameDateBlocks = await RoomBlock.findAll({
      where: {
        status: ROOM_BLOCK_ACTIVE,
        start_date: block.start_date,
        end_date: block.end_date,
        roomno: { [Op.like]: `${base}%` }
      }
    });
    blocks = sameDateBlocks.filter((b) => isBedOf(base, b.roomno));
  }

  const t = await database.transaction();
  req.transaction = t;
  await RoomDb.findAll({
    attributes: ['roomno'],
    where: { roomno: { [Op.in]: blocks.map((b) => b.roomno) } },
    transaction: t,
    lock: t.LOCK.UPDATE
  });
  await RoomBlock.update(
    { status: ROOM_BLOCK_CANCELLED, updatedBy: req.user.username },
    { where: { id: { [Op.in]: blocks.map((b) => b.id) } }, transaction: t }
  );
  await syncRoomBlockedFlag(
    blocks.map((b) => b.roomno),
    req.user.username,
    t
  );
  await t.commit();

  req.log.info('cancel_room_block_success', { id, cancelAllBeds, count: blocks.length });
  return res.status(200).send({
    message: cancelAllBeds
      ? 'Room blocks cancelled successfully for all beds'
      : 'Room block cancelled successfully'
  });
};

export const bulkCancelRoomBlocks = async (req, res) => {
  const { roomnos, includeFuture = false, includePermanent = false } = req.body;
  req.log.info('bulk_cancel_room_blocks_start', { count: roomnos ? roomnos.length : 0 });

  if (!roomnos || !Array.isArray(roomnos) || roomnos.length === 0) {
    throw new ApiError(400, 'roomnos array is required');
  }

  const t = await database.transaction();
  req.transaction = t;
  await RoomDb.findAll({
    attributes: ['roomno'],
    where: { roomno: { [Op.in]: roomnos } },
    transaction: t,
    lock: t.LOCK.UPDATE
  });
  const today = todayInIndia();
  const scopes = [
    { start_date: { [Op.lte]: today }, end_date: { [Op.gte]: today } }
  ];
  if (includeFuture) scopes.push({ start_date: { [Op.gt]: today }, end_date: { [Op.ne]: null } });
  if (includePermanent) scopes.push({ end_date: null });
  const [affectedCount] = await RoomBlock.update(
    { status: ROOM_BLOCK_CANCELLED, updatedBy: req.user.username },
    {
      where: {
        status: ROOM_BLOCK_ACTIVE,
        roomno: { [Op.in]: roomnos },
        [Op.or]: scopes
      },
      transaction: t
    }
  );
  await syncRoomBlockedFlag(roomnos, req.user.username, t);
  await t.commit();

  req.log.info('bulk_cancel_room_blocks_success', { affected: affectedCount });
  return res.status(200).send({ message: `Successfully cancelled current blocks for ${affectedCount} beds`, cancelled: affectedCount });
};

/**
 * GET /api/v1/admin/room/credits?search=...
 * Fetch members holding active room credits or search any card by cardno/name/mobile.
 */
export async function fetchRoomCredits(req, res) {
  const { search } = req.query;
  req.log.info('fetch_room_credits_start', { search });
  const result = await fetchCategoryCredits('room', search);
  return res.status(200).json({
    success: true,
    ...result
  });
}

/**
 * GET /api/v1/admin/room/credits/history?cardno=...
 * Fetch complete room credit ledger for a card.
 */
export async function fetchRoomCreditHistory(req, res) {
  const { cardno } = req.query;
  req.log.info('fetch_room_credit_history_start', { cardno });
  const data = await fetchCategoryCreditHistory('room', cardno);
  return res.status(200).json({
    success: true,
    data
  });
}

