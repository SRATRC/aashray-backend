import logger from '../config/logger.js';

const catchAsync = (fn) => (req, res, next) => {
  return Promise.resolve(fn(req, res, next)).catch(async (err) => {
    try {
      if (req.transaction) {
        await req.transaction.rollback();
        logger.warn(
          `Transaction rolled back for ${req.method} ${req.originalUrl}`
        );
      }
    } catch (rollbackError) {
      logger.error(`Error rolling back transaction: ${rollbackError.message}`);
    }
    next(err);
  });
};

export default catchAsync;

export const isDeadlockError = (err) => {
  for (let e = err, i = 0; e && i < 4; e = e.parent || e.original, i++) {
    if (e.errno === 1213 || e.code === 'ER_LOCK_DEADLOCK') return true;
  }
  return false;
};

const RETRY_BUDGET_MS = 60000;

export const catchAsyncRetry = (fn, { attempts = 3, baseDelayMs = 40 } = {}) => {
  const wrapped = async (req, res, next) => {
    const originalBody = req.body === undefined ? undefined : structuredClone(req.body);
    const startedAt = Date.now();
    let lastErr;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let captured = null;
      const capNext = (e) => { if (e !== undefined) captured = e; else next(); };
      try {
        req.transaction = undefined;
        if (originalBody !== undefined) req.body = structuredClone(originalBody);
        await fn(req, res, capNext);
      } catch (err) {
        captured = err;
      }
      if (!captured) return;
      lastErr = captured;
      const committed = req.transaction && req.transaction.finished === 'commit';
      try {
        if (req.transaction && !req.transaction.finished) await req.transaction.rollback();
      } catch (rollbackError) {
        logger.error(`Error rolling back transaction: ${rollbackError.message}`);
      }
      if (
        isDeadlockError(captured) &&
        attempt < attempts &&
        !res.headersSent &&
        !committed &&
        Date.now() - startedAt < RETRY_BUDGET_MS
      ) {
        logger.warn(
          `DB deadlock/lock-timeout on ${req.method} ${req.originalUrl}; retry ${attempt}/${attempts - 1}`
        );
        await new Promise((r) => setTimeout(r, baseDelayMs * attempt + Math.random() * baseDelayMs * 2));
        continue;
      }
      break;
    }
    return next(lastErr);
  };
  return wrapped;
};
