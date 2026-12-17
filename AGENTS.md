# Aashray Backend agent rules

Code rules are checked by `npm run lint:undef`. This file holds only what a check cannot catch.

## Branches and changes

- Branch from `dev` and target `dev`. `main` is production; it changes only by merging `dev`.
- Do not commit or push unless the user explicitly asks.
- Run a migration rollback or `npm run logs:clean` only when the user asks.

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
