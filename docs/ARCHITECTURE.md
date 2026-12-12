# System Architecture — `d2d3-cached-api`

## High-Level System Diagram

```text
                       ┌──────────────────────────────────────┐
                       │         Client / Cron Caller         │
                       └───────┬──────────────────────┬───────┘
                               │                      │
          GET /api/records     │                      │ POST /api/records/sync
          GET /api/records/    │                      │ (+ x-api-key header)
              latest           ▼                      ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                    Cloudflare Worker: d2d3-cached-api (Hono)            │
│                                                                         │
│  ┌─────────────────────────┐          ┌──────────────────────────────┐  │
│  │ GET /api/records/latest │          │ x-api-key Auth Middleware    │  │
│  │ (getLatestReadMode)     │          │ -> Enqueue to SYNC_QUEUE     │  │
│  └───┬────────┬────────┬───┘          └──────────────┬───────────────┘  │
│      │        │        │                             │                  │
│   [sync]   [frozen]  [live-cache]                    ▼                  │
│      │        │        │              ┌──────────────────────────────┐  │
│      │        │        │              │ Cloudflare Queue Consumer    │  │
│      │        │        │              │ 30s delay -> 3s poll loop    │  │
│      │        │        │              └──────────────┬───────────────┘  │
└──────┼────────┼────────┼─────────────────────────────┼──────────────────┘
       │        │        │                             │
       │        │        ▼                             │
       │        │  [set.or.th Scrape]                  │
       │        │  (Memory + 1-5s Cache)               │
       │        │                                      │
       │        ▼                                      │
       │  [caches.default] ◀───────────────────────────┤
       │  • ?mode=frozen (3600s)                       │
       │  • ?mode=live-cache (1-5s)                    │
       │  • /api/records?... (300s)                    │
       │                                               │
       ▼                                               ▼
┌─────────────────────────────────────────────────────────────────────────┐
│                 Neon Postgres (d2d3_records) + Discord                  │
│  • Writes ONLY during sync-window (12:00:00-12:01:07 / 16:29:00-16:30:07)│
│  • Read-only queries for frozen fallback & paginated /api/records       │
└─────────────────────────────────────────────────────────────────────────┘
```

## Module Responsibilities

| File              | Responsibility                                                                                   | Key Functions & Types                                                               |
| :---------------- | :----------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------- |
| `src/types.ts`    | Shared TypeScript interfaces and Worker bindings                                                 | `Env`, `SessionType`, `SyncQueueMessage`, `D2D3Row`, `ParsedSetData`, `YangonClock` |
| `src/time.ts`     | `Asia/Yangon` time conversion, session detection, and read-mode routing                          | `getYangonClock`, `toSeconds`, `detectSession`, `getLatestReadMode`, `sleep`        |
| `src/set-sync.ts` | `set.or.th` HTML scraping, 2D/3D calculation, Neon DB upserts, Discord embeds, and cache updates | `fetchAndParseSet`, `syncSetSession`, `notifyDiscord`, `refreshCaches`              |
| `src/index.ts`    | Hono HTTP router, `x-api-key` middleware, paginated query builder, and Queue consumer            | `app` (`fetch`), `queue`                                                            |

## Key Design Decisions

- **Zero DB writes outside sync windows:** Both `frozen` and `live-cache` paths are strictly read-only against Postgres (and `live-cache` bypasses Postgres completely on cache hits), preventing unnecessary database writes and compute usage outside market result windows.
- **Dual-key edge caching on `/api/records/latest`:** Separating `?mode=frozen` (`3600`s TTL) from `?mode=live-cache` (`1`–`5`s TTL) prevents short-lived live scrapes from overwriting frozen session results and ensures instant transitions when entering `12:01:08` or `16:30:08`.
- **Canonical cache keys on `/api/records`:** Query parameters (`page`, `limit`, `period`, `session`, `year`, `month`) are normalized into a fixed parameter order before checking `caches.default`, maximizing edge cache hit rates across clients.
- **Asynchronous queue polling:** `POST /api/records/sync` validates `x-api-key` and returns `202 Accepted` immediately while the Cloudflare Queue consumer handles the 30-second startup delay and 3-second polling loop independently of client connection timeouts.
