# System Architecture — `d2d3-cached-api`

## High-Level Flow

```text
[External Cron / Caller]
        │  POST /api/records/sync (+ x-api-key)
        ▼
┌───────────────────────────────────────────────┐
│ Cloudflare Worker: d2d3-cached-api (Hono)     │
│                                               │
│  ┌─────────────┐    ┌──────────────────────┐  │
│  │ x-api-key   │───▶│ POST /api/records/sync│  │
│  │ Middleware  │    │ (validate + enqueue) │  │
│  └─────────────┘    └──────────┬───────────┘  │
│                                │              │
│  ┌─────────────┐               ▼              │
│  │ GET /health │      [Cloudflare Queue:      │
│  │ GET /api/   │       d2d3-sync-queue]      │
│  │  records    │               │              │
│  │ GET /api/   │               ▼              │
│  │  records/   │    ┌──────────────────────┐  │
│  │  latest     │    │ queue() Consumer     │  │
│  └──────┬──────┘    │ 30s wait -> 3s poll  │  │
│         │           └──────────┬───────────┘  │
│         │                      │              │
└─────────┼──────────────────────┼──────────────┘
          │                      │
          ▼                      ▼
  [caches.default]      [set.or.th Overview]
  (Edge Cache)           (HTML + cheerio)
                                 │
                   ┌─────────────┴─────────────┐
                   ▼                           ▼
            [Neon Postgres]          [Discord Webhook]
            (d2d3_records)           (AM/PM Embeds)
```

## Module Responsibilities

| File              | Responsibility                                                                                   | Key Exports / Handlers                                                              |
| :---------------- | :----------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- |
| `src/types.ts`    | Shared TypeScript types and Worker environment bindings                                          | `Env`, `SessionType`, `SyncQueueMessage`, `D2D3Row`, `ParsedSetData`, `YangonClock` |
| `src/time.ts`     | `Asia/Yangon` clock formatting, session window rules, and async delay helper                     | `getYangonClock`, `toSeconds`, `detectSession`, `sleep`                             |
| `src/set-sync.ts` | Scraping `set.or.th`, deriving 2D/3D, upserting Neon Postgres, Discord alerts, and cache updates | `fetchAndParseSet`, `syncSetSession`, `notifyDiscord`, `refreshCaches`              |
| `src/index.ts`    | Hono HTTP routes, `x-api-key` auth guard, error handler, and Queue consumer entrypoint           | `app` (`fetch`), `queue`                                                            |

## Why Cloudflare Queues + Cache-Aside?

- **Decoupled background polling:** `POST /api/records/sync` returns `202 Accepted` immediately while the `queue()` consumer runs the initial delay and repeated polling loop without holding open an HTTP request.
- **Low-latency reads:** `GET /api/records/latest` and `GET /api/records` check `caches.default` first before querying Neon Postgres, and `refreshCaches` updates/invalidates those cache entries after each sync write.
- **Protected write trigger:** Requiring `x-api-key` on `/api/records/sync` prevents unauthorized callers from enqueueing sync jobs while keeping read endpoints accessible.
