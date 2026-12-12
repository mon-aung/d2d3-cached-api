# Setup & Deployment Guide — `d2d3-cached-api`

## Prerequisites

- Node.js (v18+ or v20+ recommended) and `npm`
- A Cloudflare account with **Workers** and **Queues** enabled
- A **Neon Postgres** database with the `d2d3_records` table provisioned
- (Optional) A **Discord Webhook URL** for morning/evening sync notifications

## Project Structure

```text
src/
├── types.ts       # Env bindings, D2D3Row, ParsedSetData, YangonClock, SyncQueueMessage
├── time.ts        # Asia/Yangon clock, detectSession(), getLatestReadMode(), sleep()
├── set-sync.ts    # fetchAndParseSet(), syncSetSession(), notifyDiscord(), refreshCaches()
└── index.ts       # Hono routes, x-api-key middleware, and Queue consumer
docs/
├── SETUP.md
├── CORE_LOGIC.md
└── ARCHITECTURE.md
```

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

Store sensitive values as encrypted Cloudflare secrets via Wrangler:

```bash
npx wrangler secret put DATABASE_URL
npx wrangler secret put API_KEY
npx wrangler secret put DISCORD_WEBHOOK_URL
```

For local development (`.dev.vars` — keep out of version control):

```env
DATABASE_URL=postgresql://user:password@host/dbname?sslmode=require
LATEST_CACHE_TTL=3600
ALL_CACHE_TTL=300
DISCORD_WEBHOOK_URL=[https://discord.com/api/webhooks/](https://discord.com/api/webhooks/)...
API_KEY=d2d3_your_generated_secret_key
```

## Database Schema (`d2d3_records`)

Run in Neon Postgres if the table is not yet created:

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

CREATE INDEX IF NOT EXISTS idx_d2d3_records_date_desc ON d2d3_records (date DESC, id DESC);
```

## Provision Queue & Deploy

1. Create the queue once per Cloudflare account (skip if `[code: 11009]` indicates it already exists):
   ```bash
   npx wrangler queues create d2d3-sync-queue
   ```
2. Type-check and deploy:
   ```bash
   npx tsc --noEmit
   npx wrangler deploy --config wrangler.jsonc
   ```

## Endpoints & Verification Checklist

### 1. Health Check

```bash
curl -s [https://d2d3-cached-api.d2d3.workers.dev/health](https://d2d3-cached-api.d2d3.workers.dev/health)
```

Returns `{"status":"ok","timestamp":...}`.

### 2. Trigger Sync (Protected by `x-api-key`)

- **Without key (expects `401 Unauthorized`):**
  ```bash
  curl -i -X POST "[https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm](https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm)"
  ```
- **With valid key (expects `202 Accepted` during valid window or manual `?session=am|pm`):**
  ```bash
  curl -i -X POST "[https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm](https://d2d3-cached-api.d2d3.workers.dev/api/records/sync?session=pm)" \
    -H "x-api-key: YOUR_API_KEY"
  ```

### 3. Latest Record (Time-Window Aware)

```bash
curl -s [https://d2d3-cached-api.d2d3.workers.dev/api/records/latest](https://d2d3-cached-api.d2d3.workers.dev/api/records/latest)
```

Returns the latest record using `sync-window`, `frozen`, or `live-cache` rules depending on current `Asia/Yangon` time.

### 4. Paginated & Filtered History

```bash
# Current week, page 1, 10 per page
curl -s "[https://d2d3-cached-api.d2d3.workers.dev/api/records?period=week&page=1&limit=10](https://d2d3-cached-api.d2d3.workers.dev/api/records?period=week&page=1&limit=10)"

# Specific year & month, PM sessions only
curl -s "[https://d2d3-cached-api.d2d3.workers.dev/api/records?year=2026&month=12&session=pm&page=1&limit=20](https://d2d3-cached-api.d2d3.workers.dev/api/records?year=2026&month=12&session=pm&page=1&limit=20)"
```

### 5. Live Logs

```bash
npx wrangler tail
```
