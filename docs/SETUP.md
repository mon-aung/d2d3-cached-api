# Setup & Deployment Guide — `d2d3-cached-api`

## Prerequisites

- Node.js (v18+ or v20+ recommended) and `npm`
- A Cloudflare account with **Workers** and **Queues** enabled
- A **Neon Postgres** database with the `d2d3_records` table provisioned
- (Optional) A **Discord Webhook URL** for morning/evening sync notifications

## Project Configuration (`wrangler.jsonc`)

Ensure `wrangler.jsonc` is at the project root with the `SYNC_QUEUE` producer/consumer binding and cache TTL variables configured:

```jsonc
{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "d2d3-cached-api",
	"main": "src/index.ts",
	"compatibility_date": "2025-01-01",
	"vars": {
		"LATEST_CACHE_TTL": "3600",
		"ALL_CACHE_TTL": "300",
	},
	"queues": {
		"producers": [
			{
				"queue": "d2d3-sync-queue",
				"binding": "SYNC_QUEUE",
			},
		],
		"consumers": [
			{
				"queue": "d2d3-sync-queue",
				"max_batch_size": 1,
				"max_retries": 1,
			},
		],
	},
}
```

## Environment Variables & Secrets

Configure secrets with Wrangler so they are encrypted in Cloudflare rather than committed to Git:

```bash
npx wrangler secret put DATABASE_URL
npx wrangler secret put API_KEY
npx wrangler secret put DISCORD_WEBHOOK_URL
```

For local development (`.dev.vars` — do not commit this file):

```env
DATABASE_URL=postgresql://user:password@host/dbname?sslmode=require
LATEST_CACHE_TTL=3600
ALL_CACHE_TTL=300
DISCORD_WEBHOOK_URL=[https://discord.com/api/webhooks/](https://discord.com/api/webhooks/)...
API_KEY=your-local-test-api-key
```

## Database Schema (`d2d3_records`)

Create the `d2d3_records` table in Neon Postgres if it does not already exist:

```sql
CREATE TABLE IF NOT EXISTS d2d3_records (
	id SERIAL PRIMARY KEY,
	day VARCHAR(20) NOT NULL,
	date DATE NOT NULL UNIQUE,
	am_2d VARCHAR(10) NOT NULL DEFAULT '--',
	pm_2d VARCHAR(10) NOT NULL DEFAULT '--',
	am_3d VARCHAR(10) NOT NULL DEFAULT '---',
	pm_3d VARCHAR(10) NOT NULL DEFAULT '---',
	am_set VARCHAR(32) NOT NULL DEFAULT '-',
	am_value VARCHAR(32) NOT NULL DEFAULT '-',
	pm_set VARCHAR(32) NOT NULL DEFAULT '-',
	pm_value VARCHAR(32) NOT NULL DEFAULT '-',
	is_am SMALLINT NOT NULL DEFAULT 0,
	is_pm SMALLINT NOT NULL DEFAULT 0,
	am_time VARCHAR(16) NOT NULL DEFAULT '',
	pm_time VARCHAR(16) NOT NULL DEFAULT '',
	status VARCHAR(20) NOT NULL DEFAULT 'active',
	updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
```

## Provision Queue & Deploy

1. Create the queue once per account (skip if `[code: 11009]` indicates it already exists):
   ```bash
   npx wrangler queues create d2d3-sync-queue
   ```
2. Type-check and deploy the Worker:
   ```bash
   npx tsc --noEmit
   npx wrangler deploy --config wrangler.jsonc
   ```

## Verification Checklist

1. **Health check:**

   ```bash
   curl -s [https://d2d3-cached-api.d2d3.workers.dev/health](https://d2d3-cached-api.d2d3.workers.dev/health)
   ```

   Expected: `{"status":"ok","timestamp":...}`

2. **Reject unauthorized sync (`401`):**

   ```bash
   curl -i -X POST "[https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm](https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm)"
   ```

   Expected: `HTTP/2 401` with `{"error":"Unauthorized"}`

3. **Trigger authorized sync (`202` or `400` outside window):**

   ```bash
   curl -i -X POST "[https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm](https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm)" \
     -H "x-api-key: YOUR_API_KEY"
   ```

   Expected: `HTTP/2 202` when inside a valid window or manual session, and `HTTP/2 400` when outside AM/PM windows without `session`.

4. **Stream live logs:**
   ```bash
   npx wrangler tail
   ```
