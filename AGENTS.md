# Aashray Backend agent rules

Most code rules are checked by `npm run lint:undef`. This file holds only what no check catches yet.

## Branches and changes

- Branch from `dev` and target `dev`. `main` is production; it changes only by merging `dev`.
- Do not commit or push unless the user explicitly asks.
- Run a migration rollback or `npm run logs:clean` only when the user asks.
- After a change, run `npm run lint:undef`, `npm run test:journeys` (15 seconds, real bookings and payments) and the tests that cover it. CI runs lint and every test on each pull request into `dev` or `main`.

## Code rules no check covers

- Inside a request transaction, pass `{ transaction: req.transaction }` to every Sequelize call. A missed one writes outside the transaction and survives a rollback.
- Wrap controllers in `catchAsync()`; it rolls back `req.transaction` on an error.

## Live environments

- The `aashray` MCP server is production and read-only. Never change production through it.
- QA, staging and pull request previews use the aashray-qa skill. Keep production and QA checks apart, and confirm the target before any live check.
- In GitHub Actions reviews, the MCP server, databases and tests are unavailable. Do not call them there.

## What a live check does not prove

- An empty database-activity result does not prove lock or deadlock handling.
- An empty console log does not prove the process never failed. The tool reads only the file tail.
- A restart count alone does not prove a crash. Compare start times and read console errors.
- Use dummy values for secret-redaction tests. Never add test secrets, locks or deadlocks to production.
- Report the environment, the check time, and which behavior stayed untested.
