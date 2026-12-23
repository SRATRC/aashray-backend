# Aashray Backend

The API behind the Aashray member app and staff panel. Node.js 23 (ES modules), Express, Sequelize and MySQL 8.

## Where to look

| Question | Answer |
| --- | --- |
| How does the product work? | [aashray-docs](https://github.com/SRATRC/aashray-docs/tree/main/docs/business-logic) (team access only) |
| Why is this rule so odd? | [docs/decisions.md](docs/decisions.md) |
| What are the rules for a change? | [AGENTS.md](AGENTS.md) |
| Which endpoints exist? | `routes/client/`, `routes/admin/`, `routes/wifi/`, and the mounts in `app.js` |
| What is in the database? | `models/`, with links in `models/associations.js` |
| How do I read production safely? | [mcp-server/README.md](mcp-server/README.md) |

## Run it locally

1. Install Node.js 23 (the app crashes at startup on Node.js 26) and MySQL 8, then run `npm ci`.
2. Create an empty database.
3. Copy `.env.example` to `.env.dev` and fill it in. Use Razorpay test keys. Set `LOG_DIR=./logs`.
4. Run `npm run dev`. The first start creates the tables.
5. Check it: `curl http://localhost:3000/api/health`.

The app reads `.env.<NODE_ENV>`, and `NODE_ENV` defaults to `dev`. The scheduled jobs run separately with `npm run start:cron`, and the WhatsApp service with `npm run start:whatsapp`.

## Tests

`npm test` runs lint, then every test. It needs a `.env.test` that points to its own database, because each run **empties the tables it uses**. Never point it at a database you care about.

## Migrations

- Create one with `npx sequelize migration:generate --name <what-changes>`. Write it with `module.exports`.
- Run them with `NODE_ENV=dev npx sequelize db:migrate`. The migration tool reads `config/config.js`, not `config/database.js`.
- A new model gets its table at startup. A change to an existing table needs a migration.
- The older migrations fail on a brand-new database, because its tables already match the models. Test yours on a copy of an existing database.
- The production deployment runs every pending migration on the live database.

## Deployment

A push to `main` deploys to production through `.github/workflows/node.js.yml`: it installs, writes `.env.prod` from the `PROD_ENV_FILE` GitHub secret, migrates, then reloads four PM2 processes (`BackendAPI`, `CronJob`, `WhatsAppService`, `MCPServer`).

- **New setting:** add it to `.env.example` and your local files, and add it to `PROD_ENV_FILE` before you merge to `main`.
- **Logs:** JSON files in `/home/ubuntu/logs`, kept for 90 days. Search by `correlationId` to follow one request.
- **By hand, if GitHub Actions is down:** run the same steps as that workflow file, in order.
