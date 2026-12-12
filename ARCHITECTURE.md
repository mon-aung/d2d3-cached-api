# Project Architecture & Requirements Specification

## 1. Overview & Objectives

Build a high-efficiency, edge-cached REST API designed to run at **$0/month** under normal load while scaling seamlessly when traffic grows.

- **Traffic Profile:** Mostly read-heavy requests served from edge cache; database activity concentrated within ~5 hours/day on weekdays (~110 active hours/month).
- **Primary Cost Target:** $0/month on free tiers, with zero-downtime upgrade paths when daily API requests exceed 100,000/day.
- **Target Region:** Global Edge (low-latency edge execution in Asia-Pacific / Tokyo).

---

## 2. Technology Stack

| Layer               | Technology                                            | Tier & Limits                                                             |
| :------------------ | :---------------------------------------------------- | :------------------------------------------------------------------------ |
| **Language**        | TypeScript (ES2022+)                                  | V8 Isolate Runtime                                                        |
| **API Framework**   | Hono (`hono`)                                         | Ultra-lightweight edge router                                             |
| **Compute / Edge**  | Cloudflare Workers                                    | Free: 100,000 req/day, 10 ms CPU/req<br>Paid ($5/mo): 10M req/mo included |
| **Edge Caching**    | Cloudflare Cache API (`caches.default`)               | Unlimited cache operations (512 MB max/object)                            |
| **Database**        | Neon Serverless PostgreSQL                            | Free: 100 CU-hours/mo, 1 GB storage, auto-suspend after 5 min idle        |
| **DB Driver / ORM** | `@neondatabase/serverless` + Drizzle ORM _(optional)_ | HTTP/WebSocket serverless driver (no TCP pool exhaustion)                 |
| **CLI & Local Dev** | Wrangler (`wrangler`)                                 | Local edge & cache simulation                                             |

---

## 3. System Architecture & Request Flow

Client Request
│
▼
[ Cloudflare Worker (Hono API) ]
│
├──► 1. Check Edge Cache (caches.default)
│ ├── HIT ──► Return cached JSON immediately (< 1 ms CPU; DB stays asleep)
│ └── MISS ──► Proceed to Database
│
└──► 2. Query Neon Serverless Postgres (HTTP via @neondatabase/serverless)
├── Wakes DB automatically (~300-500 ms cold start if idle > 5 min)
├── Fetches data & builds JSON response with Cache-Control headers
├── Stores response in Edge Cache asynchronously via ctx.waitUntil()
└── Returns JSON response to client

### Core Architectural Rules

1. **Cache-First Reads:** Every `GET` endpoint must check `caches.default` before initializing a database connection so Neon remains suspended outside active weekday hours.
2. **Non-Blocking Cache Writes:** Always use `c.executionCtx.waitUntil(cache.put(...))` so cache storage never delays the HTTP response.
3. **Cache Invalidation on Writes:** Any `POST`, `PUT`, `PATCH`, or `DELETE` operation during the 5-hour weekday window must purge affected cache keys (`cache.delete(cacheKey)`) or rely on explicit `Cache-Control: public, max-age=<seconds>` TTLs.
4. **CPU Budget Discipline:** Keep per-request CPU execution well below the 10 ms Free-tier ceiling (avoid heavy synchronous JSON transformations, large crypto loops, or Node-only native modules).

---

## 4. Recommended Project Directory Structure

```text
├── src/
│   ├── index.ts              # Hono app entry point & global middleware
│   ├── routes/
│   │   ├── health.ts         # Lightweight health check (no DB hit)
│   │   └── items.ts          # Cached GET & cache-invalidating write routes
│   ├── db/
│   │   ├── client.ts         # Neon serverless HTTP client factory
│   │   └── schema.ts         # Drizzle ORM schema definitions (optional)
│   ├── middleware/
│   │   └── edgeCache.ts      # Reusable Cloudflare Cache API middleware
│   └── types/
│       └── env.ts            # Cloudflare Worker Bindings (DATABASE_URL, etc.)
├── wrangler.toml             # Cloudflare Worker configuration & environment bindings
├── package.json
├── tsconfig.json
└── ARCHITECTURE.md
```
