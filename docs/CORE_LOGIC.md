# Core Business Logic — `d2d3-cached-api`

## 1. Timezone & Session Rules (`Asia/Yangon` / MMT)

All scheduling, session detection, and time-window checks evaluate current time in **`Asia/Yangon`** (`getYangonClock()`):

- **Weekdays vs. Weekends:** Saturdays and Sundays set `isWeekday = false` (`detectSession()` returns `null`, and the live read mode defaults to `'live-cache'`).
- **Morning Sync Window (`am`):** `12:00:00 <= t <= 12:01:07`
- **Evening Sync Window (`pm`):** `16:29:00 <= t <= 16:30:07`

## 2. Scraping & 2D / 3D Digit Derivation (`fetchAndParseSet`)

1. Fetches HTML from `https://www.set.or.th/en/market/product/stock/overview`.
2. Parses with `cheerio`, targeting the second table (`$('table').eq(1)`), first `tbody`, first `tr`: - `setLast`: `td` index `1` (first `div` text, trimmed) - `setValue`: `td` index `7` (first `div` text, trimmed) 3. Splits `setLast` on `.` (`decimalPart`) and `setValue` on `.` (`integerPart`): - `firstDigit` = `decimalPart[0]` - `secondDigit` = `decimalPart[1]` - `thirdDigit` = last character of `integerPart` 4. Computes: - **`d2`** = `${secondDigit}${thirdDigit}` - **`d3`** = `${firstDigit}${secondDigit}${thirdDigit}`
3. Validates `decimalPart.length >= 2` and `integerPart.length >= 1` before returning; throws on incomplete or malformed HTML so valid DB/cache entries are not overwritten.

## 3. Today Endpoint: `GET /api/records/today`

Scans/reads strictly for **today's `Asia/Yangon` date (`clock.date`)**:

- **During `sync-window` (`12:00:00`–`12:01:07` or `16:29:00`–`16:30:07`):** Runs `syncSetSession()` for the active session, updates today's DB row and edge caches, and returns the saved `D2D3Row` (`data`).
- **Outside `sync-window`:** Checks `/api/records/today?date=YYYY-MM-DD` in `caches.default`. On cache miss, queries `d2d3_records` with `WHERE date = ${clock.date} LIMIT 1`.
- **Empty Date Behavior:** If no row exists for today's date, **does not scrape live data**—returns `data: null` (`source: 'db-today-empty'`) with a short cache TTL (`15`s) so newly synced records appear promptly once written.

## 4. Live Endpoint: `GET /api/records/live` (Unified Response Format)

Uses the 3-mode time-window flow while normalizing `data` into a **single unified `LivePayload` schema** (`date`, `day`, `session`, `time`, `d2`, `d3`, `set_last`, `set_value`) across `sync-window`, `frozen`, and `live-cache` via `toLivePayload()`:

| `Asia/Yangon` Time Window (Weekdays)                                 | Mode          | DB Write?                  | Edge Cache Key & TTL                                                             | Response `data` Format                                     |
| :------------------------------------------------------------------- | :------------ | :------------------------- | :------------------------------------------------------------------------------- | :--------------------------------------------------------- |
| **`12:00:00` – `12:01:07`** (AM)<br>**`16:29:00` – `16:30:07`** (PM) | `sync-window` | **Yes** (`syncSetSession`) | `/api/records/live?mode=frozen`<br>(`max-age=LATEST_CACHE_TTL`, default `3600`s) | Unified `LivePayload` mapped from the synced DB row        |
| **`12:01:08` – `13:00:00`** (AM)<br>**`16:30:08` – `17:30:00`** (PM) | `frozen`      | **No** (Read-only)         | `/api/records/live?mode=frozen`<br>(`max-age=LATEST_CACHE_TTL`, default `3600`s) | Unified `LivePayload` mapped from the cached/latest DB row |
| **All other times** (and weekends)                                   | `live-cache`  | **No** (Never writes DB)   | `/api/records/live?mode=live-cache`<br>(`max-age=LIVE_CACHE_SECONDS`, `1`–`5`s)  | Unified `LivePayload` from live `set.or.th` scrape         |

## 5. Background Queue Sync (`POST /api/records/sync` + `queue()`)

1. `POST /api/records/sync` validates `x-api-key` against `env.API_KEY`.
2. Checks `manualSession` (`?session=am|pm`) or `detectSession(clock)`; rejects with `400` if outside both windows without a manual session.
3. Enqueues a `SyncQueueMessage` onto `SYNC_QUEUE` and returns `202 Accepted`.
4. The `queue()` consumer:
   - Waits `INITIAL_DELAY_MS` (`30_000` ms).
   - Polls `syncSetSession()` every `POLL_INTERVAL_MS` (`3_000` ms) while `detectSession(clock)` remains active (or up to `MANUAL_TEST_MAX_ITERATIONS = 5` iterations for manual test runs outside scheduled windows).
   - Acknowledges the message (`message.ack()`) once the window closes.

## 6. Database Upsert, Notifications & Cache Refresh (`syncSetSession`)

- **Upsert (`d2d3_records`):** Looks up `WHERE date = ${clock.date}`:
  - Updates `am_*` (with `is_am = 1`) or `pm_*` (with `is_pm = 1`) if a row for today already exists.
  - Inserts a new row with placeholders (`'--'`, `'---'`, `'-'`) for the opposite session if no row exists for today.
- **Discord (`notifyDiscord`):** Posts an embed with `Date (MMT)`, `Session Time`, `2D / 3D`, `SET Last`, and `SET Value` when `DISCORD_WEBHOOK_URL` is configured.
- **Cache Refresh (`refreshCaches`):** Updates `/api/records/today?date=${clock.date}` and `/api/records/live?mode=frozen` (already shaped as `LivePayload`), and purges `/api/records`.

## 7. Pagination & Filtering (`GET /api/records`)

Supports parameterized filtering and pagination cached via canonicalized query URLs (`max-age=ALL_CACHE_TTL`, default `300`s):

- **Pagination:** `page` (1-based, default `1`), `limit` (`1..100`, default `20`).
- **Relative Period (`period`):** `week` (current ISO week Monday–Sunday), `month` (current calendar month), or `year` (current calendar year), anchored to `Asia/Yangon`.
- **Explicit Calendar Filters:** `year` (`YYYY`), `month` (`1..12`, defaults to current Yangon year if `year` and `period=year` are omitted).
- **Session Filter (`session`):** `am` (`is_am = 1`) or `pm` (`is_pm = 1`).
