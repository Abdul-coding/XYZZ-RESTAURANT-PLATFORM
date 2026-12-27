# XYZZ Smart Restaurant Platform

Production-oriented NestJS MVP implementing the approved V1 backend architecture:

- Private QR dining sessions, one per phone, with anonymous session tokens
- One bill per visit covering all its orders, payments and refunds
- Branch-specific menus, variants, add-ons, and configurable tax snapshots
- Payment-before-order workflow with idempotent payment references
- Load-balanced waiter assignment
- FCFS kitchen queue and item-level ready/delivered tracking
- JWT/RBAC staff security and SSE notifications
- Ratings, complaints, tips, audit-ready schema, PostgreSQL, Redis, and RabbitMQ infrastructure

## Run locally

```bash
cp .env.example .env
npm install
npm run prisma:migrate
npm run prisma:seed
npm run start:dev
```

### Using local Postgres (no Docker)

1) Ensure Postgres is running locally and create the database:

```bash
createdb xyzz
```

2) Set `DATABASE_URL` in `.env` to match your local credentials, for example:

```bash
DATABASE_URL=postgresql://<user>:<password>@localhost:5432/xyzz?schema=public
```

If you see `PrismaClientInitializationError P1010`, it means Postgres rejected the username/password in `DATABASE_URL`.

### Using Docker (Postgres/Redis/RabbitMQ)

```bash
docker compose up -d postgres redis rabbitmq
```

Health check: `GET http://localhost:3000/api/v1/health`

Seeded admin: `admin@xyzz.local` / `ChangeMe123!` (change immediately outside local development).

## Demo payment mode

`PAYMENT_DEMO_MODE` in `.env` controls demo payments everywhere. Restart the API after changing it.

- `true`: references beginning with `demo_pay_` are accepted, as well as real payments.
- `false`, or anything else: only real payments are accepted. Use this in production.

Cash and card collected by a waiter work in both modes. No online gateway is connected yet, so with
demo mode off the customer app offers "At the table" only. The server never accepts an arbitrary
client payment-success flag.

API responses follow the project contract:

```json
{ "success": true, "data": {}, "message": "Success" }
```
