import {
  CardDb,
  Transactions,
  TravelBusPassengers,
  TravelBusGroup,
  RoomBooking,
  FlatBooking,
  TravelDb,
  UtsavBooking,
  FoodDb
} from '../models/associations.js';
import {
  STATUS_PAYMENT_COMPLETED,
  STATUS_CASH_COMPLETED,
  STATUS_PAYMENT_PENDING,
  STATUS_ADMIN_CANCELLED,
  STATUS_CANCELLED,
  STATUS_CASH_PENDING,
  STATUS_CREDITED,
  STATUS_CONFIRMED,
  TYPE_ADHYAYAN,
  ERR_CARD_NOT_FOUND,
  TYPE_ROOM,
  TYPE_FLAT,
  ROOM_STATUS_PENDING_CHECKIN,
  STATUS_PAYMENT_FAILED,
  TYPE_UTSAV,
  TYPE_TRAVEL,
  STATUS_PAYMENT_AUTHORIZED,
  MAX_APP_PAYMENT_DURATION_MINUTES
} from '../config/constants.js';
import { v4 as uuidv4 } from 'uuid';
import { Sequelize, QueryTypes } from 'sequelize';
import database from '../config/database.js';
import ApiError from '../utils/ApiError.js';
import Razorpay from 'razorpay';
import moment from 'moment';
import { getBookingType, ifMigrated } from './booking.helper.js';
import { validateCard } from './card.helper.js';
import logger from '../config/logger.js';

export async function createPendingTransaction(
  card,
  booking,
  category,
  amount,
  updatedBy,
  t,
  cashAllowed = false
) {
  if (card.country && card.country != 'India') {
    cashAllowed = true;
  }

  const transaction = await Transactions.create(
    {
      cardno: card.cardno,
      bookingid: booking.bookingid,
      category,
      amount,
      status: cashAllowed ? STATUS_CASH_PENDING : STATUS_PAYMENT_PENDING,
      updatedBy
    },
    { transaction: t }
  );

  logger.info('create_pending_transaction', { transactionId: transaction.id, cardno: card.cardno, bookingid: booking.bookingid, category, amount, cashAllowed });

  const discountedAmount = await useCredit(
    card,
    booking,
    transaction,
    amount,
    updatedBy,
    t
  );

  return { transaction, discountedAmount };
}

export async function userCancelBooking(user, booking, t) {
  var transaction = await Transactions.findOne({
    where: { bookingid: booking.bookingid },
    order: [['id', 'DESC']]
  });

  if (transaction) {
    await userCancelTransaction(user, null, transaction, t);
    // A pending fare top-up (see adjustTravelAmount) must not outlive the booking.
    // Only travel fares get top-ups, so other booking types skip the sweep.
    if (transaction.category === TYPE_TRAVEL) {
      await cancelPendingTopUps(booking.bookingid, transaction.category, user.username, t, {
        status: STATUS_CANCELLED
      });
    }
  }

  await booking.update(
    {
      status: STATUS_CANCELLED,
      updatedBy: user.username
    },
    { transaction: t }
  );
}

export async function adminCancelTransaction(user, card, transaction, t) {
  return await cancelTransaction(user, card, transaction, t, true);
}

export async function userCancelTransaction(user, card, transaction, t) {
  return await cancelTransaction(user, card, transaction, t, false);
}

export async function cancelTransactions(user, transactions, t, admin = false) {
  const transactionsByCard = transactions.reduce((acc, transaction) => {
    const cardno = transaction.cardno;
    acc[cardno] = acc[cardno] || [];
    acc[cardno].push(transaction);
    return acc;
  }, {});

  for (const cardno in transactionsByCard) {
    const cardTransactions = transactionsByCard[cardno];
    const card = await validateCard(cardno);

    for (const transaction of cardTransactions) {
      await cancelTransaction(user, card, transaction, t, admin);
    }
  }
}

export async function cancelTransaction(
  user,
  card,
  transaction,
  t,
  admin = false
) {
  logger.info('cancel_transaction_start', { transactionId: transaction.id, status: transaction.status, admin });

  if (!card) {
    card = await validateCard(transaction.cardno);
  }

  // Remove from bus assignment if assigned
  const busAssignment = await TravelBusPassengers.findOne({
    where: {
      bookingid: transaction.bookingid
    },
    transaction: t
  });

  if (busAssignment) {

    await TravelBusGroup.update(
      {
        coordinator_bookingid: null
      },
      {
        where: {
          id: busAssignment.bus_group_id,
          coordinator_bookingid: transaction.bookingid
        },
        transaction: t
      }
    );

    await TravelBusPassengers.destroy({
      where: {
        bookingid: transaction.bookingid
      },
      transaction: t
    });

    logger.info(
      'cancel_travel_removed_from_bus',
      {
        bookingid: transaction.bookingid,
        busGroupId: busAssignment.bus_group_id
      }
    );
  }

  const bookingType = getBookingType(transaction);

  if (
    !admin &&
    [TYPE_TRAVEL, TYPE_UTSAV].includes(bookingType) &&
    [STATUS_PAYMENT_COMPLETED, STATUS_CASH_COMPLETED].includes(transaction.status)
  ) {
    // User cancelling a paid travel/utsav booking via the app:
    // no credits are issued and the transaction stays 'completed'.
    // Pending/failed transactions deliberately fall through so they still
    // get marked cancelled below (otherwise they'd be left dangling).
    logger.info('cancel_transaction_user_no_credits', { transactionId: transaction.id, bookingType });
    return { credits: 0 }; // no credits added
  }

  var status = admin ? STATUS_ADMIN_CANCELLED : STATUS_CANCELLED;
  var description = transaction.description;

  const totalAmount = transaction.amount + transaction.discount;
  const credits =
    transaction.status == STATUS_PAYMENT_COMPLETED ||
      transaction.status == STATUS_CASH_COMPLETED
      ? totalAmount
      : transaction.discount;

  switch (transaction.status) {
    case STATUS_PAYMENT_COMPLETED:
    case STATUS_CASH_COMPLETED:
    case STATUS_PAYMENT_PENDING:
    case STATUS_CASH_PENDING:
    case STATUS_PAYMENT_FAILED:
    case STATUS_PAYMENT_AUTHORIZED:
      if (
        !admin &&
        ([TYPE_ADHYAYAN, TYPE_UTSAV].includes(bookingType) ||
        ifMigrated(transaction)) &&
        [STATUS_PAYMENT_COMPLETED, STATUS_CASH_COMPLETED].includes(transaction.status)
      ) {
        // Paid Adhyayan/Utsav cancelled by user: no refund, keep txn as completed for reports
        status = transaction.status;
      } else if (
        !admin &&
        [TYPE_ADHYAYAN].includes(bookingType) &&
        ![STATUS_PAYMENT_COMPLETED, STATUS_CASH_COMPLETED].includes(transaction.status)
      ) {
        // Adhyayan pending/failed cancelled by user: no credit restoration, just cancel
        // status already set to STATUS_CANCELLED above
      } else if (credits > 0) {
        // Travel/Utsav pending/failed: restore discount back as credits
        // Room/Flat/Food: always restore credits
        // Admin cancels any type: restore credits
        await addCredit(user, card, bookingType, credits, t);
        status = STATUS_CREDITED;
        description = `credits added: ${credits}`;
      }
      break;

    case STATUS_CANCELLED:
      if (admin) {
        // A cancelled transaction was never paid: a paid one that the member
        // cancels stays completed (see above), and one whose applied credit
        // went back is marked credited. So the only money owed here is credit
        // that was applied and not returned, which is the discount.
        const creditAmount = Number(transaction.discount) || 0;
        if (creditAmount > 0) {
          await addCredit(user, card, bookingType, creditAmount, t);
          status = STATUS_CREDITED;
          description = `credits added: ${creditAmount}`;
        } else {
          status = STATUS_ADMIN_CANCELLED;
        }
      } else {
        throw new ApiError(400, 'Cannot cancel already cancelled transaction');
      }
      break;

    case STATUS_ADMIN_CANCELLED:
    case STATUS_CREDITED:
      throw new ApiError(
        400,
        'Cannot cancel already admin cancelled or credited transaction'
      );

    default:
      throw new ApiError(400, 'Invalid status provided');
  }

  await transaction.update(
    {
      description,
      status,
      updatedBy: user.username
    },
    { transaction: t }
  );

  logger.info('cancel_transaction_success', { transactionId: transaction.id, fromStatus: transaction.status, toStatus: status, credits });
  return { credits };
}

const SETTLED_AT_ZERO = 'Balance updated to 0 (settled, nothing to pay)';

/**
 * Staff edit of the amount on a travel charge.
 *
 * `amount` is the NET the member owes: the value the travel report shows
 * (`transactions.amount`, already after credit) and the staff form sends back.
 * Credit already applied (`transaction.discount`) stays as it is. This never
 * adds or refunds wallet credit, so the credit is not counted twice. Sending
 * the same value again changes nothing. Staff may edit the amount whatever the
 * payment state; status is left alone, with one exception: a net of 0 on a
 * charge that is still pending is settled (cash pending -> cash completed,
 * online pending and payment failed -> completed). Raising a charge that
 * such an edit settled reopens it to cash pending (no payment was ever received;
 * cash pending is skipped by the 24 h cancel job).
 * No payment can ever arrive for 0, so a pending row would stay unpaid until
 * the 24 h job cancelled the booking. Returns { settled, reopened } so the
 * caller can move the booking too.
 */
export async function adjustAmount(transaction, amount, updatedBy, t) {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new ApiError(400, 'Amount must be a non-negative number');
  }

  const current = Number(transaction.amount);

  const settleStatus =
    amount === 0
      ? {
          [STATUS_PAYMENT_PENDING]: STATUS_PAYMENT_COMPLETED,
          [STATUS_CASH_PENDING]: STATUS_CASH_COMPLETED,
          [STATUS_PAYMENT_FAILED]: STATUS_PAYMENT_COMPLETED
        }[transaction.status]
      : undefined;

  // A charge that a 0 edit settled (marked in its description) was never paid.
  // Raising it again must ask the member to pay and must not leave a refundable
  // "completed" row. A charge that really was paid has no marker and keeps its
  // status (N11). Reopening relies on the SETTLED_AT_ZERO description mark.
  // Both kinds reopen to cash pending: the 30-min job only cancels payment
  // pending / payment failed rows older than 24 h, so reopening an old online
  // charge as payment pending would cancel the booking at once. The member can
  // still pay cash pending (it is in PAYABLE_TRANSACTION_STATUSES).
  const reopenStatus =
    amount > 0 &&
    current === 0 &&
    String(transaction.description || '').startsWith(SETTLED_AT_ZERO)
      ? {
          [STATUS_PAYMENT_COMPLETED]: STATUS_CASH_PENDING,
          [STATUS_CASH_COMPLETED]: STATUS_CASH_PENDING
        }[transaction.status]
      : undefined;

  if (current === amount && !settleStatus) {
    return { settled: false, reopened: false };
  }

  const discount = Number(transaction.discount) || 0;
  const credits = discount > 0 ? ` (credits used: ${discount})` : '';
  const newStatus = settleStatus || reopenStatus;

  await transaction.update(
    {
      amount,
      ...(newStatus && { status: newStatus }),
      description: settleStatus
        ? `${SETTLED_AT_ZERO}${credits}`
        : `Balance updated to ${amount}${credits}`,
      updatedBy
    },
    { transaction: t }
  );

  return { settled: !!settleStatus, reopened: !!reopenStatus };
}

// Description mark on the extra charge raised when staff increase the fare of a
// booking that was already paid. Rows carrying it are never the booking's main
// charge (that is the lowest id for the booking and category).
export const TOP_UP_MARK = 'Fare top-up';

const isReallyPaid = (txn) =>
  [STATUS_PAYMENT_COMPLETED, STATUS_CASH_COMPLETED].includes(txn.status) &&
  !String(txn.description || '').startsWith(SETTLED_AT_ZERO);

export const UNPAID_TRANSACTION_STATUSES = [STATUS_CASH_PENDING, STATUS_PAYMENT_PENDING, STATUS_PAYMENT_FAILED];
export const UNPAID_TOP_UP_STATUSES = UNPAID_TRANSACTION_STATUSES;

export async function findUnpaidBookingTransaction(bookingid, t) {
  return await Transactions.findOne({
    where: {
      bookingid,
      status: UNPAID_TRANSACTION_STATUSES,
      amount: { [Sequelize.Op.gt]: 0 }
    },
    transaction: t
  });
}

/**
 * Pick the primary booking transaction from an in-memory list of transactions
 * (ordered by createdAt ASC). For flats, looks for category === TYPE_FLAT first.
 */
export function pickPrimaryCheckoutTransaction(transactionsList = [], isFlat = false) {
  if (isFlat) {
    return transactionsList.find((t) => t.category === TYPE_FLAT) || null;
  }
  return transactionsList[0] || null;
}

/**
 * Fetch the primary booking transaction from the database for checkout / refund calculations.
 * Always orders by createdAt ASC to consistently target the main booking charge.
 */
export async function getPrimaryCheckoutTransaction(bookingid, isFlat = false, options = {}) {
  const where = { bookingid };
  if (isFlat) {
    where.category = TYPE_FLAT;
  }
  return Transactions.findOne({
    where,
    order: [['createdAt', 'ASC']],
    ...options
  });
}

// A top-up that has not received money yet. Never the main charge (rows[0]).
const isPendingTopUp = (r) =>
  UNPAID_TOP_UP_STATUSES.includes(r.status) && String(r.description || '').startsWith(TOP_UP_MARK);

// transactions has no index on bookingid, so a locking read by booking would
// lock every row in the table (and deadlock parallel cancels). The booking's
// charges are found with a plain read and then locked or updated by id only.
async function findTravelChargeRows(bookingid, category, t) {
  return Transactions.findAll({
    where: { bookingid, category },
    order: [['id', 'ASC']],
    transaction: t
  });
}

// Cancels by id, and only while the row is still unpaid: a top-up the webhook
// completed a moment ago keeps its payment.
async function cancelTopUpRows(rows, status, updatedBy, t, log) {
  let cancelled = 0;
  for (const row of rows) {
    const [affected] = await Transactions.update(
      { status, description: `${TOP_UP_MARK} cancelled`, updatedBy },
      { where: { id: row.id, status: UNPAID_TOP_UP_STATUSES }, transaction: t }
    );
    if (affected) {
      cancelled += 1;
      log.info('travel_top_up_cancelled', { bookingid: row.bookingid, transactionId: row.id, amount: row.amount, status });
    }
  }
  return cancelled;
}

/**
 * Cancels the pending extra charges of a booking (see adjustTravelAmount).
 * They never received money and carry no credit, so nothing is refunded. A top-up
 * that was already paid is left alone: the caller decides what to do with money.
 * `status` follows who cancelled: a member cancel passes STATUS_CANCELLED.
 */
export async function cancelPendingTopUps(
  bookingid,
  category,
  updatedBy,
  t,
  { status = STATUS_ADMIN_CANCELLED, log = logger } = {}
) {
  const rows = await findTravelChargeRows(bookingid, category, t);
  const pending = rows.slice(1).filter(isPendingTopUp);
  return cancelTopUpRows(pending, status, updatedBy, t, log);
}

/**
 * Staff edit of the amount on a travel booking (all amounts are net of applied
 * credit, i.e. the `amount` field). Locks the booking's transactions by id.
 * The caller must hold the travel booking's row lock (updateBooking does).
 *
 * Nothing really paid yet: same as adjustAmount (edit, 0 settles, reopen).
 * Really paid (a completed row without the settled-at-zero mark), with
 * paid = sum of completed amounts and N the new amount:
 *  - N > paid: exactly one pending top-up row for N - paid (cash pending, so the
 *    30 min job leaves the confirmed booking alone and the app can still pay it).
 *  - N == paid: any pending top-up is cancelled.
 *  - N < paid: any pending top-up is cancelled, paid - N goes back to the payer
 *    as travel credit, and the completed rows are lowered so they sum to N.
 * A paid top-up is a completed row, so it counts toward `paid` next time.
 * Returns { settled, reopened, topUp } like adjustAmount, topUp is the case name.
 */
export async function adjustTravelAmount(bookingid, amount, user, t, log = logger) {
  if (!Number.isFinite(amount) || amount < 0) {
    throw new ApiError(400, 'Amount must be a non-negative number');
  }
  // transactions.amount is DECIMAL(10,0): a fraction would be rounded silently
  // by MySQL, so the stored charge would not match what staff typed.
  if (!Number.isInteger(amount)) {
    throw new ApiError(400, 'Amount must be a whole number of rupees');
  }

  // The caller holds the travel booking's row lock, so no other fare change on
  // this booking can add a charge between the plain read and the lock by id.
  const found = await findTravelChargeRows(bookingid, TYPE_TRAVEL, t);
  const rows = found.length
    ? await Transactions.findAll({
        where: { id: found.map((r) => r.id) },
        order: [['id', 'ASC']],
        lock: t.LOCK.UPDATE,
        transaction: t
      })
    : [];
  if (rows.length === 0) {
    throw new ApiError(404, 'Transaction not found');
  }
  // An authorized payment is neither pending nor paid yet: editing now could
  // raise a second top-up for money that is about to be captured.
  if (rows.some((r) => r.status === STATUS_PAYMENT_AUTHORIZED)) {
    throw new ApiError(409, 'A payment for this booking is in progress. Try again in a few minutes.');
  }

  const main = rows[0];
  const completed = rows.filter((r) =>
    [STATUS_PAYMENT_COMPLETED, STATUS_CASH_COMPLETED].includes(r.status)
  );

  if (!completed.some(isReallyPaid)) {
    log.info('travel_amount_edit_unpaid', { bookingid, transactionId: main.id, amount });
    return { ...(await adjustAmount(main, amount, user.username, t)), topUp: null };
  }

  // All sums and compares are in paise: DECIMAL amounts summed as floats drift
  // (100.1 + 50.2 !== 150.3), which would raise a tiny top-up on a same-fare edit.
  const amountP = toPaise(amount);
  const paidP = completed.reduce((sum, r) => sum + toPaise(Number(r.amount)), 0);
  const paid = paidP / 100;
  const pendingTopUps = rows.slice(1).filter(isPendingTopUp);
  const base = { settled: false, reopened: false };

  if (amountP > paidP) {
    const diff = (amountP - paidP) / 100;
    const [keep, ...extra] = pendingTopUps;
    await cancelTopUpRows(extra, STATUS_ADMIN_CANCELLED, user.username, t, log);
    if (keep) {
      if (toPaise(Number(keep.amount)) !== toPaise(diff)) {
        // The Razorpay order stays on the row, as on any edited charge: /pay
        // always makes a fresh order, and a payment already in progress must
        // still find this row in the webhook, which then checks paid vs owed.
        await keep.update(
          { amount: diff, description: `${TOP_UP_MARK}: ${diff} (fare ${amount}, paid ${paid})`, status: STATUS_CASH_PENDING, updatedBy: user.username },
          { transaction: t }
        );
      }
      log.info('travel_top_up_updated', { bookingid, transactionId: keep.id, paid, amount, topUp: diff });
      return { ...base, topUp: 'updated' };
    }
    const created = await Transactions.create(
      {
        cardno: main.cardno,
        bookingid,
        category: main.category,
        amount: diff,
        status: STATUS_CASH_PENDING,
        description: `${TOP_UP_MARK}: ${diff} (fare ${amount}, paid ${paid})`,
        updatedBy: user.username
      },
      { transaction: t }
    );
    log.info('travel_top_up_created', { bookingid, transactionId: created.id, paid, amount, topUp: diff });
    return { ...base, topUp: 'created' };
  }

  await cancelTopUpRows(pendingTopUps, STATUS_ADMIN_CANCELLED, user.username, t, log);

  if (amountP === paidP) {
    log.info('travel_amount_edit_same_as_paid', { bookingid, paid, cancelledTopUps: pendingTopUps.length });
    return { ...base, topUp: pendingTopUps.length ? 'cancelled' : null };
  }

  // amount < paid: refund the difference, newest paid row first.
  const refundTotal = (paidP - amountP) / 100;
  let refundP = paidP - amountP;
  const card = await validateCard(main.cardno);
  await addCredit(user, card, TYPE_TRAVEL, refundTotal, t);
  for (const row of [...completed].reverse()) {
    if (refundP <= 0) break;
    const rowP = toPaise(Number(row.amount));
    const cutP = Math.min(rowP, refundP);
    if (cutP <= 0) continue;
    refundP -= cutP;
    await row.update(
      {
        amount: (rowP - cutP) / 100,
        description: `Fare lowered from ${paid} to ${amount}: ${cutP / 100} refunded as travel credit`,
        updatedBy: user.username
      },
      { transaction: t }
    );
  }
  log.info('travel_amount_edit_refunded', { bookingid, paid, amount, refunded: refundTotal, cardno: main.cardno });
  return { ...base, topUp: 'refunded' };
}

function getCreditType(bookingType) {
  const creditType = bookingType == TYPE_FLAT ? TYPE_ROOM : bookingType;

  return creditType;
}

/**
 * Safely parses credits from card_db.credits which could be a JSON object,
 * a JSON string, or null/undefined.
 * @param {object|string|null} rawCredits
 * @returns {object} Object with credit keys (e.g. { travel: 1800 })
 */
export function parseCredits(rawCredits) {
  if (!rawCredits) return {};
  if (typeof rawCredits === 'object' && !Array.isArray(rawCredits)) return rawCredits;
  if (typeof rawCredits === 'string') {
    try {
      const parsed = JSON.parse(rawCredits);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

export async function addCredit(user, card, bookingType, credits, t) {
  const creditType = getCreditType(bookingType);

  // Re-fetch card record with row lock if transaction is active to prevent race conditions
  const targetCard =
    (await CardDb.findOne({
      where: { cardno: card.cardno },
      transaction: t,
      lock: t ? t.LOCK.UPDATE : undefined
    })) || card;

  const currentCredits = parseCredits(targetCard.credits);
  const previousCredits = currentCredits[creditType] || 0;
  const newBalance = previousCredits + credits;

  const updatedCredits = getUpdatedCredits(
    currentCredits,
    creditType,
    newBalance
  );

  await targetCard.update(
    {
      credits: updatedCredits,
      updatedBy: user.username
    },
    { transaction: t }
  );

  // Keep in-memory card reference in sync for caller
  card.credits = updatedCredits;
  card.updatedBy = user.username;
}

export async function useCredit(card, booking, transaction, amount, updatedBy, t) {
  const bookingType = getBookingType(transaction);
  const creditType = getCreditType(bookingType);

  // Re-fetch card record with row lock if transaction is active to prevent race conditions
  const targetCard =
    (await CardDb.findOne({
      where: { cardno: card.cardno },
      transaction: t,
      lock: t ? t.LOCK.UPDATE : undefined
    })) || card;

  const currentCredits = parseCredits(targetCard.credits);
  const availableCredits = currentCredits[creditType] || 0;

  if (availableCredits <= 0) {
    return amount;
  }

  const creditsUsed = Math.min(amount, availableCredits);
  const discountedAmount = amount - creditsUsed;
  const status =
    amount > availableCredits ? transaction.status : STATUS_PAYMENT_COMPLETED;

  await transaction.update(
    {
      status,
      discount: creditsUsed,
      amount: discountedAmount,
      // set to discount amount
      description: `credits used: ${creditsUsed}`,
      updatedBy
    },
    { transaction: t }
  );

  // After applying credits, if the transaction is complete
  // then confirm the booking. Meals pass no booking: a meal has no status.
  if (status == STATUS_PAYMENT_COMPLETED && booking) {
    const bookingStatus =
      bookingType == TYPE_ROOM || bookingType == TYPE_FLAT
        ? ROOM_STATUS_PENDING_CHECKIN
        : STATUS_CONFIRMED;

    await booking.update(
      {
        status: bookingStatus,
        updatedBy
      },
      { transaction: t }
    );
  }

  const updatedCredits = getUpdatedCredits(
    currentCredits,
    creditType,
    availableCredits - creditsUsed
  );

  await targetCard.update(
    {
      credits: updatedCredits,
      updatedBy
    },
    { transaction: t }
  );

  // Keep in-memory card reference in sync for caller
  card.credits = updatedCredits;
  card.updatedBy = updatedBy;

  return discountedAmount;
}

/**
 * Calculates and deducts usable credits from a card for a transaction.
 * **Note:** This function mutates the `card.credits` object.
 * If you only need to calculate without mutation, pass a deep copy of `card.credits`.
 * @param {object} card - The card object, which will be mutated.
 * @param {string} bookingType - The type of booking.
 * @param {number} amount - The transaction amount.
 * @returns {number} The amount of credits used.
 */
export function usableCredits(card, bookingType, amount) {
  const creditType = getCreditType(bookingType);
  const creditsObj = parseCredits(card.credits);

  const totalCredits = creditsObj[creditType] || 0;
  const usable = Math.min(amount, totalCredits);

  card.credits = { ...creditsObj };
  const remaining = totalCredits - usable;
  if (remaining > 0) {
    card.credits[creditType] = remaining;
  } else {
    delete card.credits[creditType];
  }

  return usable;
}

export function getUpdatedCredits(cardOrCredits, creditType, newCredits) {
  const credits = parseCredits(cardOrCredits?.credits || cardOrCredits);
  const updatedCredits = { ...credits };

  if (newCredits > 0) {
    updatedCredits[creditType] = newCredits;
  } else {
    delete updatedCredits[creditType];
  }

  return updatedCredits;
}

const getRazorpayClient = () =>
  new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET
  });

// Envs where Razorpay orders are real (created/fetched via the API). Elsewhere
// order ids are local uuid stubs and must not be sent to Razorpay.
const isRazorpayLiveEnv = () => ['prod', 'qa'].includes(process.env.NODE_ENV);

// Order creation/lookup runs while a FOR UPDATE lock is held on the pending
// transactions, so a hung Razorpay call would pin a DB connection and block
// concurrent confirmations. Bound every Razorpay HTTP call so a slow/hung
// response fails fast and releases the lock instead of holding it indefinitely.
const RAZORPAY_REQUEST_TIMEOUT_MS = 15000;

const withRazorpayTimeout = async (promise, label) => {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(label)), RAZORPAY_REQUEST_TIMEOUT_MS);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
};

export const fetchRazorpayPayment = async (paymentId) => {
  if (!paymentId) {
    throw new ApiError(400, 'Razorpay payment id is required');
  }

  try {
    return await withRazorpayTimeout(
      getRazorpayClient().payments.fetch(paymentId),
      'razorpay_payment_fetch_timeout'
    );
  } catch (err) {
    const statusCode =
      Number(err?.statusCode ?? err?.error?.statusCode) || undefined;

    // Split the log event so on-call can tell a caller sending a payment id we
    // cannot read apart from Razorpay being down. The route is unauthenticated
    // while the secret is missing, so the first is expected noise and the
    // second is an incident.
    //
    // Both still answer 503, which Razorpay retries. A 4xx here is not proof
    // the payment is fake: Razorpay delivers within a second of capture, so a
    // genuine payment can briefly read back as unknown. Answering 400 would
    // spend our only retry on that race and lose the payment.
    logger.error(
      statusCode && statusCode < 500
        ? 'razorpay_payment_fetch_rejected'
        : 'razorpay_payment_fetch_failed',
      {
        paymentId,
        statusCode,
        error: err?.message ?? err?.error?.description
      }
    );
    throw new ApiError(503, 'Unable to verify payment with Razorpay');
  }
};

export const generateOrderId = async (amount) => {
  const razorpay = getRazorpayClient();

  const options = {
    amount: amount * 100,
    currency: 'INR',
    receipt: uuidv4(),
    notes: {
      app: 'aashray',
      env: process.env.NODE_ENV
    }
  };

  var order;
  if (isRazorpayLiveEnv() && amount > 0) {
    order = await withRazorpayTimeout(
      razorpay.orders.create(options),
      'razorpay_order_create_timeout'
    );
  } else {
    options['id'] = uuidv4();
    order = options;
  }

  return order;
};

export async function getPendingTransactions(timeFilter) {
  // only get pending transactions for India based users
  const transactions = await Transactions.findAll({
    include: [
      {
        model: CardDb,
        attributes: ['cardno', 'email', 'mobno'],
        required: true,
        where: {
          country: 'India'
        }
      }
    ],
    where: {
      // only get transactions with status STATUS_PAYMENT_PENDING
      // STATUS_CASH_PENDING is reserved for transactions created from
      // admin
      status: [STATUS_PAYMENT_PENDING, STATUS_PAYMENT_FAILED],
      createdAt: {
        [Sequelize.Op.lte]: timeFilter
      }
    }
  });

  return transactions;
}

// Statuses a transaction can still be paid from. Anything else is settled or
// dead, and stamping a new order id on it would let a later webhook reopen it.
// verifyPayment acts on the same list, so keep it shared: if the two drift, the
// webhook and the order stamp disagree about the same transaction.
export const PAYABLE_TRANSACTION_STATUSES = [
  STATUS_PAYMENT_PENDING,
  STATUS_CASH_PENDING,
  STATUS_PAYMENT_FAILED,
  STATUS_PAYMENT_AUTHORIZED
];

// Amounts are DECIMAL, so they reach us as floats. Round when converting to
// paise, the unit Razorpay works in, or a fraction of a paise of drift decides
// a comparison.
export const toPaise = (amount) => Math.round(amount * 100);

export async function updateRazorpayTransactions(
  bookingIds,
  transactionIds,
  razorpay_order_id,
  t
) {
  // MySQL cannot use an index through `id IN (NULL) OR ...`, so an empty side
  // turns a 3-row primary-key lookup into a full scan - and the UPDATE below
  // then holds a table-wide write lock for its duration. Build the clause from
  // the arrays that actually have entries.
  const idClauses = [
    bookingIds?.length && { bookingid: bookingIds },
    transactionIds?.length && { id: transactionIds }
  ].filter(Boolean);

  if (idClauses.length === 0) return;

  const where = {
    ...(idClauses.length === 1
      ? idClauses[0]
      : { [Sequelize.Op.or]: idClauses }),
    status: PAYABLE_TRANSACTION_STATUSES
  };

  // I know i am running this query twice but for logging purposes it is better to do it this way
  const transactionsToUpdate = await Transactions.findAll({
    where,
    transaction: t
  });

  logger.info('update_razorpay_transactions_start', { razorpay_order_id, count: transactionsToUpdate.length });

  await Transactions.update(
    {
      razorpay_order_id: razorpay_order_id
    },
    {
      where,
      transaction: t
    }
  );
}

/**
 * Splits unsettled transactions into the ones a payment still covers and the
 * ones it does not, settling them in creation order until the money runs out.
 *
 * A booking flow that builds its order from a subtotal leaves transactions
 * stamped with an order id worth less than they cost, and settling all of them
 * hands out bookings nobody paid for.
 *
 * `remainingInPaise` is what the payment has left after the transactions it
 * already settled. Razorpay delivers the same payment more than once - order
 * order_TKp4lCuDbgtvZD saw `captured` and then `authorized` a second apart -
 * and each delivery only reads the still-unsettled rows, so a budget measured
 * against the payment total would hand the leftover rows a second, free pass.
 *
 * @param {Array} transactions - unsettled transactions sharing one order id
 * @param {number} remainingInPaise - payment amount minus what it already settled
 */
export const splitTransactionsByPayment = (transactions, remainingInPaise) => {
  const ordered = [...transactions].sort((a, b) => a.id - b.id);

  // The amount is the only evidence of what was collected, and verifyPayment
  // reads it out of an unauthenticated request body. Settle nothing without a
  // usable one: omitting the field must not buy what a real payment could not.
  // Razorpay has sent it on all 26,329 webhooks so far, so this costs nothing
  // in practice, and razorpay_underpaid_order logs every time it fires.
  if (!Number.isFinite(remainingInPaise)) {
    return { covered: [], uncovered: ordered };
  }

  let runningInPaise = 0;
  const firstUnaffordable = ordered.findIndex((txn) => {
    runningInPaise += toPaise(txn.amount);
    return runningInPaise > remainingInPaise;
  });

  return firstUnaffordable === -1
    ? { covered: ordered, uncovered: [] }
    : {
        covered: ordered.slice(0, firstUnaffordable),
        uncovered: ordered.slice(firstUnaffordable)
      };
};

export const owedInPaise = (transactions) =>
  transactions.reduce((sum, txn) => sum + toPaise(txn.amount), 0);

// Razorpay order statuses that are still payable, so the order can be reused.
const REUSABLE_RAZORPAY_ORDER_STATUSES = ['created', 'attempted'];

/**
 * Returns the Razorpay order id shared by every transaction, or null.
 * Only returns an id when ALL transactions carry the same non-null
 * razorpay_order_id. A mixed or partial set (some blank, or differing ids)
 * means a fresh order is safer.
 */
export const getSharedRazorpayOrderId = (transactions) => {
  if (!transactions || transactions.length === 0) return null;
  const orderIds = new Set(transactions.map((txn) => txn.razorpay_order_id));
  const [orderId] = [...orderIds];
  return orderIds.size === 1 && orderId ? orderId : null;
};

/**
 * Inspects an existing Razorpay order to decide whether it can be reused.
 * Returns:
 *   { order } -> reuse this order (still payable and amount matches)
 *   { paid }  -> order already paid; caller must NOT create a new one
 *   null      -> not reusable; a fresh order should be created
 * In non prod/qa envs the stored id is a local uuid (no real Razorpay order),
 * so a payable stub is reconstructed instead of calling Razorpay.
 */
export const inspectRazorpayOrder = async (razorpay_order_id, amount) => {
  const expectedAmount = toPaise(amount);
  const payableStub = {
    order: { id: razorpay_order_id, amount: expectedAmount, currency: 'INR' }
  };

  // Non prod/qa: stored id is a local uuid, no real Razorpay order to fetch.
  if (!isRazorpayLiveEnv()) {
    return payableStub;
  }

  try {
    const order = await withRazorpayTimeout(
      getRazorpayClient().orders.fetch(razorpay_order_id),
      'razorpay_order_fetch_timeout'
    );
    if (!order) return null;
    if (order.status === 'paid') return { paid: true };
    if (
      REUSABLE_RAZORPAY_ORDER_STATUSES.includes(order.status) &&
      order.amount === expectedAmount
    ) {
      return { order };
    }
    return null;
  } catch (err) {
    // A definitive 4xx (order not found / bad request / auth) means the stored
    // id is permanently broken — reusing it would leave the customer unable to
    // ever pay. Fall through to creating a fresh order instead.
    const statusCode = Number(err?.statusCode ?? err?.error?.statusCode);
    if (statusCode >= 400 && statusCode < 500) {
      logger.error('razorpay_order_fetch_invalid_order', {
        razorpay_order_id,
        statusCode,
        error: err?.message ?? err?.error?.description
      });
      return null;
    }

    // Transient (network / 5xx / timeout): fail closed by reusing the existing
    // order id instead of minting a new one, which would overwrite and orphan
    // an in-flight payment. Razorpay rejects re-paying a paid/expired order, so
    // this cannot double-charge.
    logger.warn('razorpay_order_fetch_failed_reusing_existing', {
      razorpay_order_id,
      error: err?.message ?? err?.error?.description
    });
    return payableStub;
  }
};

/**
 * Idempotently resolves the Razorpay order for a set of pending transactions.
 *
 * If the transactions already share a reusable (still payable, same-amount)
 * order it is returned as-is, so retrying "Pay" never overwrites the stored
 * razorpay_order_id and never orphans an in-flight payment. A new order is
 * created and persisted only when there is no reusable one.
 *
 * @throws ApiError(409) when the existing order was already paid — that needs
 *   reconciliation, not another payable order (avoids double-charging). Checked
 *   before the expiry rejection below, so a transaction that is both stale in
 *   our DB (e.g. a delayed webhook) and already paid on Razorpay is reconciled
 *   (409), never told its payment "expired" and retried.
 * @throws ApiError(400) when an online pending/failed transaction is older
 *   than the 24-hour window. Cash pending transactions never expire.
 */
export const resolveOrderForTransactions = async (transactions, t) => {
  // Derive the amount from the rows rather than take it as an argument. A
  // caller-supplied total is a second copy of a number this function can read,
  // so it can only ever differ by mistake - which is the defect this guards.
  const amount = transactions.reduce((sum, txn) => sum + txn.amount, 0);
  const existingOrderId = getSharedRazorpayOrderId(transactions);
  const existing = existingOrderId
    ? await inspectRazorpayOrder(existingOrderId, amount)
    : null;

  if (existing?.paid) {
    throw new ApiError(
      409,
      'Payment already received for this booking. Please contact support if it is not yet confirmed.'
    );
  }

  const paymentCutoff = moment
    .utc()
    .subtract(MAX_APP_PAYMENT_DURATION_MINUTES, 'minutes');
  const expiredTransactions = transactions.filter(
    (txn) =>
      txn.status !== STATUS_CASH_PENDING &&
      moment.utc(txn.createdAt).isSameOrBefore(paymentCutoff)
  );

  if (expiredTransactions.length > 0) {
    logger.warn('resolve_order_expired_transactions', {
      cardno: transactions[0]?.cardno,
      transactionIds: expiredTransactions.map((txn) => txn.id)
    });
    throw new ApiError(
      400,
      'One or more payments have expired. Please refresh and try again.'
    );
  }

  if (existing?.order) {
    logger.info('reuse_existing_razorpay_order', {
      razorpay_order_id: existingOrderId,
      amount
    });
    return existing.order;
  }

  const order = await generateOrderId(amount);
  // Stamp exactly the transactions the amount came from. Passing the caller's
  // booking ids instead widened the update to every transaction on those
  // bookings - including ones belonging to another card, which the request body
  // can name - so paying this order completed them too.
  await updateRazorpayTransactions(
    [],
    transactions.map((txn) => txn.id),
    order.id,
    t
  );
  return order;
};

/**
 * Fetches and formats credit ledger history for a given cardno and category.
 * Handles both additions (status: 'credited') and deductions (credits used),
 * including unrefunded cancellations for travel & utsav.
 */
export async function getCreditTransactionsByCard(cardno, category) {
  const Op = Sequelize.Op;
  const allTransactions = await Transactions.findAll({
    where: {
      cardno,
      [Op.or]: [
        { status: STATUS_CREDITED },
        {
          status: STATUS_PAYMENT_COMPLETED,
          description: { [Op.like]: '%credits used:%' }
        },
        {
          status: STATUS_CANCELLED,
          category: { [Op.in]: [TYPE_TRAVEL, TYPE_UTSAV] },
          description: { [Op.like]: '%credits used:%' }
        }
      ]
    },
    order: [['createdAt', 'ASC']],
    raw: true
  });

  let remainingCredits = 0;
  const formatted = [];

  for (const t of allTransactions) {
    const actualCategory = t.category;
    const isUsed =
      (t.status === STATUS_PAYMENT_COMPLETED ||
        (t.status === STATUS_CANCELLED && [TYPE_TRAVEL, TYPE_UTSAV].includes(actualCategory))) &&
      t.description?.toLowerCase().includes('credits used');

    const isMeal = (cat) => ['breakfast', 'lunch', 'dinner'].includes(cat);

    const categoryMatch = (actualCat, queryCat) => {
      if (queryCat === 'food') return isMeal(actualCat);
      return actualCat === queryCat;
    };

    const creditCategory = actualCategory === TYPE_FLAT ? TYPE_ROOM : actualCategory;
    if (t.status === STATUS_CREDITED && categoryMatch(creditCategory, category)) {
      const match = t.description?.match(/credits added:\s*(\d+)/i);
      const creditedAmount = match ? parseInt(match[1], 10) : Number(t.amount || 0);
      const discountUsed = Number(t.discount || 0);

      // If credits were originally used for this booking and later restored on cancellation
      if (discountUsed > 0 && String(t.createdAt) !== String(t.updatedAt)) {
        // Record initial credit deduction when booking was made
        remainingCredits -= discountUsed;
        const isPaid = creditedAmount > discountUsed;
        const amt = Number(t.amount || 0);

        formatted.push({
          cardno: t.cardno,
          bookingid: t.bookingid,
          category: actualCategory,
          razorpay_order_id: t.razorpay_order_id || null,
          date: t.createdAt,
          credited_amount: null,
          credits_used: discountUsed,
          discount_used: discountUsed,
          amount_paid: isPaid ? amt : 0,
          amount_unpaid: isPaid ? 0 : amt,
          is_paid: isPaid,
          transaction_type: 'USED',
          remaining_credit: remainingCredits
        });

        // Record credit restoration upon cancellation
        remainingCredits += creditedAmount;
        formatted.push({
          cardno: t.cardno,
          bookingid: t.bookingid,
          category: actualCategory,
          razorpay_order_id: t.razorpay_order_id || null,
          date: t.updatedAt || t.createdAt,
          credited_amount: creditedAmount,
          credits_used: null,
          discount_used: null,
          amount_paid: 0,
          transaction_type: 'CREDITED',
          remaining_credit: remainingCredits
        });
      } else if (creditedAmount > 0) {
        remainingCredits += creditedAmount;
        formatted.push({
          cardno: t.cardno,
          bookingid: t.bookingid,
          category: actualCategory,
          razorpay_order_id: t.razorpay_order_id || null,
          date: t.updatedAt || t.createdAt,
          credited_amount: creditedAmount,
          credits_used: null,
          discount_used: null,
          amount_paid: 0,
          transaction_type: 'CREDITED',
          remaining_credit: remainingCredits
        });
      }
    } else if (isUsed) {
      const match = t.description?.match(/credits used:\s*(\d+)/i);
      const used = match ? parseInt(match[1], 10) : (Number(t.discount) || 0);

      // Skip 0 credits used entries (e.g. 0-night day visit bookings with 0 charges)
      if (used <= 0) {
        continue;
      }

      const isFlatBooking = actualCategory === TYPE_FLAT;
      const deductFromCategory = isFlatBooking ? TYPE_ROOM : actualCategory;

      if (categoryMatch(deductFromCategory, category)) {
        remainingCredits -= used;

        let isPaid = false;
        const amt = Number(t.amount) || 0;
        if (t.status === STATUS_PAYMENT_COMPLETED || t.status === STATUS_CASH_COMPLETED) {
          isPaid = true;
        }

        formatted.push({
          cardno: t.cardno,
          bookingid: t.bookingid,
          category: actualCategory,
          razorpay_order_id: t.razorpay_order_id || null,
          date: t.createdAt,
          credited_amount: null,
          credits_used: used,
          discount_used: used,
          amount_paid: isPaid ? amt : 0,
          amount_unpaid: isPaid ? 0 : amt,
          is_paid: isPaid,
          transaction_type: 'USED',
          remaining_credit: remainingCredits
        });
      }
    }
  }

  // Sort chronologically in case a restored transaction added an earlier createdAt event
  formatted.sort((a, b) => new Date(a.date) - new Date(b.date));

  // Recalculate running credit balance in exact chronological order
  let running = 0;
  for (const item of formatted) {
    if (item.transaction_type === 'CREDITED') {
      running += Number(item.credited_amount || 0);
    } else {
      running -= Number(item.credits_used || 0);
    }
    item.remaining_credit = running;
  }

  // Batch-fetch booking details for quick-view in admin ledger modals (scoped by category)
  const bookingIds = [...new Set(formatted.map((f) => f.bookingid).filter(Boolean))];
  if (bookingIds.length > 0) {
    const bookingMap = {};
    try {
      if (category === TYPE_ROOM) {
        const [roomBookings, flatBookings] = await Promise.all([
          RoomBooking.findAll({ where: { bookingid: bookingIds }, raw: true }),
          FlatBooking.findAll({ where: { bookingid: bookingIds }, raw: true })
        ]);
        for (const b of roomBookings) {
          bookingMap[b.bookingid] = {
            bookingType: 'Room',
            bookingid: b.bookingid,
            roomno: b.roomno,
            roomtype: b.roomtype,
            checkin: b.checkin,
            checkout: b.checkout,
            nights: b.nights,
            status: b.status,
            cardno: b.cardno,
            bookedBy: b.bookedBy
          };
        }
        for (const b of flatBookings) {
          bookingMap[b.bookingid] = {
            bookingType: 'Flat',
            bookingid: b.bookingid,
            roomno: b.flatno,
            roomtype: 'Flat',
            checkin: b.checkin,
            checkout: b.checkout,
            nights: b.nights,
            status: b.status,
            cardno: b.cardno,
            bookedBy: b.bookedBy
          };
        }
      } else if (category === TYPE_TRAVEL) {
        const travelBookings = await TravelDb.findAll({ where: { bookingid: bookingIds }, raw: true });
        for (const b of travelBookings) {
          bookingMap[b.bookingid] = {
            bookingType: 'Travel',
            bookingid: b.bookingid,
            date: b.date,
            pickup_point: b.pickup_point,
            drop_point: b.drop_point,
            travel_type: b.type,
            total_people: b.total_people,
            status: b.status,
            cardno: b.cardno,
            bookedBy: b.bookedBy
          };
        }
      } else if (category === TYPE_UTSAV) {
        const utsavBookings = await UtsavBooking.findAll({ where: { bookingid: bookingIds }, raw: true });
        for (const b of utsavBookings) {
          bookingMap[b.bookingid] = {
            bookingType: 'Utsav',
            bookingid: b.bookingid,
            utsavid: b.utsavid,
            packageid: b.packageid,
            arrival: b.arrival,
            roomno: b.roomno,
            status: b.status,
            cardno: b.cardno,
            bookedBy: b.bookedBy
          };
        }
      } else if (category === 'food') {
        const foodBookings = await FoodDb.findAll({ where: { id: bookingIds }, raw: true });
        for (const b of foodBookings) {
          const hasAnyMeal = Boolean(b.breakfast || b.lunch || b.dinner);
          bookingMap[String(b.id)] = {
            bookingType: 'Food',
            bookingid: String(b.id),
            date: b.date,
            meals: {
              breakfast: Boolean(b.breakfast),
              lunch: Boolean(b.lunch),
              dinner: Boolean(b.dinner)
            },
            status: hasAnyMeal ? STATUS_CONFIRMED : STATUS_CANCELLED,
            cardno: b.cardno,
            bookedBy: b.bookedBy
          };
        }
      }
    } catch (fetchErr) {
      logger.warn('Failed to batch fetch booking details for credit history', { error: fetchErr.message });
    }

    for (const item of formatted) {
      const details = (item.bookingid && bookingMap[String(item.bookingid)]) || null;
      if (details && details.bookingType === 'Food' && details.meals && item.category in details.meals) {
        item.booking_details = {
          ...details,
          status: details.meals[item.category] ? STATUS_CONFIRMED : STATUS_CANCELLED
        };
      } else {
        item.booking_details = details;
      }
    }
  }

  return { formatted, remainingCredits: running };
}

/**
 * Generic helper to fetch members holding active credits for a category,
 * or search any member by cardno/name/mobile.
 * @param {string} category - 'travel', 'food', 'room', or 'utsav'
 * @param {string} search - optional query
 */
export async function fetchCategoryCredits(category, search = '') {
  if (![TYPE_ROOM, TYPE_TRAVEL, TYPE_UTSAV, 'food'].includes(category)) {
    throw new ApiError(400, 'Invalid credit category');
  }
  const cleanSearch = search ? String(search).trim() : '';

  if (cleanSearch) {
    const isNumeric = /^\d+$/.test(cleanSearch);
    const searchConditions = [
      { cardno: { [Sequelize.Op.like]: `%${cleanSearch}%` } },
      { issuedto: { [Sequelize.Op.like]: `%${cleanSearch}%` } }
    ];

    if (isNumeric) {
      const cleanMob = cleanSearch.length > 10 ? cleanSearch.slice(-10) : cleanSearch;
      searchConditions.push({ mobno: cleanMob });
    }

    const cards = await CardDb.findAll({
      where: {
        [Sequelize.Op.or]: searchConditions
      },
      attributes: ['cardno', 'issuedto', 'mobno', 'email', 'center', 'res_status', 'credits'],
      order: [['issuedto', 'ASC']],
      limit: 50,
      raw: true
    });

    const formatted = cards.map((c) => {
      const parsed = parseCredits(c.credits);
      const creditVal = parsed[category] || 0;
      return {
        cardno: c.cardno,
        issuedto: c.issuedto,
        mobno: c.mobno,
        email: c.email,
        center: c.center,
        res_status: c.res_status,
        creditBalance: creditVal,
        [`${category}Credit`]: creditVal
      };
    });

    return {
      data: formatted,
      summary: null
    };
  }

  // Load all members holding active credit OR having credit history for this category
  const txCategories =
    category === TYPE_ROOM
      ? [TYPE_ROOM, TYPE_FLAT]
      : category === 'food'
        ? ['breakfast', 'lunch', 'dinner']
        : [category];

  const historyRows = await database.query(
    `
    SELECT DISTINCT cardno
    FROM transactions
    WHERE category IN (:txCategories)
      AND (
        status = :statusCredited
        OR (status = :statusCompleted AND discount > 0 AND description LIKE '%credits used:%')
        OR (status = :statusCancelled AND category IN (:travelUtsav) AND discount > 0 AND description LIKE '%credits used:%')
      )
    `,
    {
      replacements: {
        txCategories,
        statusCredited: STATUS_CREDITED,
        statusCompleted: STATUS_PAYMENT_COMPLETED,
        statusCancelled: STATUS_CANCELLED,
        travelUtsav: [TYPE_TRAVEL, TYPE_UTSAV]
      },
      type: QueryTypes.SELECT,
      raw: true
    }
  );
  const historyCardnos = historyRows.map((r) => r.cardno).filter(Boolean);

  const activeCondition = `
    credits IS NOT NULL
    AND TRIM(credits) != ''
    AND credits != '{}'
    AND JSON_EXTRACT(credits, '$.${category}') > 0
  `;

  const cardholders = await database.query(
    historyCardnos.length > 0
      ? `
        SELECT cardno, issuedto, mobno, email, center, res_status, credits
        FROM card_db
        WHERE (${activeCondition}) OR cardno IN (:historyCardnos)
        ORDER BY issuedto ASC
      `
      : `
        SELECT cardno, issuedto, mobno, email, center, res_status, credits
        FROM card_db
        WHERE ${activeCondition}
        ORDER BY issuedto ASC
      `,
    {
      replacements: { historyCardnos },
      type: QueryTypes.SELECT,
      raw: true
    }
  );

  let totalCreditsAmount = 0;
  let activeMembersCount = 0;
  const formatted = cardholders.map((c) => {
    const parsed = parseCredits(c.credits);
    const creditVal = parsed[category] || 0;
    totalCreditsAmount += creditVal;
    if (creditVal > 0) activeMembersCount++;
    return {
      cardno: c.cardno,
      issuedto: c.issuedto,
      mobno: c.mobno,
      email: c.email,
      center: c.center,
      res_status: c.res_status,
      creditBalance: creditVal,
      [`${category}Credit`]: creditVal
    };
  });

  return {
    data: formatted,
    summary: {
      totalMembers: activeMembersCount,
      totalHistoryMembers: formatted.length,
      totalCreditsAmount
    }
  };
}

/**
 * Generic helper to fetch credit history for a member and category.
 * @param {string} category - 'travel', 'food', 'room', or 'utsav'
 * @param {string} cardno
 */
export async function fetchCategoryCreditHistory(category, cardno) {
  if (!cardno) {
    throw new ApiError(400, 'cardno is required');
  }

  const card = await CardDb.findOne({
    where: { cardno: String(cardno).trim() },
    attributes: ['cardno', 'issuedto', 'mobno', 'email', 'center', 'res_status', 'credits'],
    raw: true
  });

  if (!card) {
    throw new ApiError(404, 'Card not found');
  }

  const { formatted, remainingCredits } = await getCreditTransactionsByCard(card.cardno, category);
  const parsedCredits = parseCredits(card.credits);
  const currentBalance = parsedCredits[category] || 0;

  return {
    card: {
      cardno: card.cardno,
      issuedto: card.issuedto,
      mobno: card.mobno,
      email: card.email,
      center: card.center,
      res_status: card.res_status,
      currentBalance
    },
    transactions: formatted,
    remainingCredits
  };
}


