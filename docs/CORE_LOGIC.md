# Core Business Logic — `d2d3-cached-api`

## 1. Timezone & Session Rules (`Asia/Yangon` / MMT)

All scheduling and window checks evaluate current time in **`Asia/Yangon`** (`getYangonClock()`):

- **Weekdays vs. Weekends:** Saturdays and Sundays set `isWeekday = false` (`detectSession()` returns `null`, and `getLatestReadMode()` returns `'live-cache'`).
- **Morning Sync Window (`am`):** `12:00:00 <= t <= 12:01:07`
- **Evening Sync Window (`pm`):** `16:29:00 <= t <= 16:30:07`

## 2. Scraping & 2D / 3D Digit Derivation (`fetchAndParseSet`)

1. Fetches HTML from `https://www.set.or.th/en/market/product/stock/overview`.
2. Parses with `cheerio`, targeting the second table (`$('table').eq(1)`), first `tbody`, first `tr`:
   - `setLast`: `td` index `1` (first `div` text, trimmed)
   - `setValue`: `td` index `7` (first `div` text, trimmed)
3. Splits `setLast` on `.` (`decimalPart`) and `setValue` on `.` (`integerPart`):
   - `firstDigit` = `decimalPart[0]`
   - `secondDigit` = `decimalPart[1]`
   - `thirdDigit` = last character of `integerPart`
4. Computes:
   - **`d2`** = `${secondDigit}${thirdDigit}`
   - **`d3`** = `${firstDigit}${secondDigit}${thirdDigit}`
5. Validates `decimalPart.length >= 2` and `integerPart.length >= 1` before returning; throws on incomplete/malformed HTML so valid DB/cache entries are not overwritten.

## 3. Three-Mode Behavior for `GET /api/records/latest` (`getLatestReadMode`)

| `Asia/Yangon` Time Window (Weekdays)                                 | Mode          | DB Write?                  | Edge Cache Key & TTL                                                               | Behavior                                                                                                                                 |
| :------------------------------------------------------------------- | :------------ | :------------------------- | :--------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------- |
| **`12:00:00` – `12:01:07`** (AM)<br>**`16:29:00` – `16:30:07`** (PM) | `sync-window` | **Yes** (`syncSetSession`) | `/api/records/latest?mode=frozen`<br>(`max-age=LATEST_CACHE_TTL`, default `3600`s) | Scrapes `set.or.th`, upserts DB, and updates `?mode=frozen` cache on each sync write.                                                    |
| **`12:01:08` – `13:00:00`** (AM)<br>**`16:30:08` – `17:30:00`** (PM) | `frozen`      | **No** (Read-only)         | `/api/records/latest?mode=frozen`<br>(`max-age=LATEST_CACHE_TTL`, default `3600`s) | Returns the cached result captured during the preceding sync window (on cache miss, reads latest DB row once and caches it).             |
| **All other times** (and weekends)                                   | `live-cache`  | **No** (Never writes DB)   | `/api/records/latest?mode=live-cache`<br>(`max-age=LIVE_CACHE_SECONDS`, `1`–`5`s)  | Scrapes `set.or.th` live in memory and caches for 1–5 seconds so concurrent/repeated requests share the fresh scrape without hitting DB. |

## 4. Background Queue Sync (`POST /api/records/sync` + `queue()`)

1. `POST /api/records/sync` validates `x-api-key` against `env.API_KEY`.
2. Checks `manualSession` (`?session=am|pm`) or `detectSession(clock)`; rejects with `400` if outside both windows without a manual session.
3. Enqueues a `SyncQueueMessage` onto `SYNC_QUEUE` and returns `202 Accepted`.
4. The `queue()` consumer:
   - Waits `INITIAL_DELAY_MS` (`30_000` ms).
   - Polls `syncSetSession()` every `POLL_INTERVAL_MS` (`3_000` ms) while `detectSession(clock)` remains active (or up to `MANUAL_TEST_MAX_ITERATIONS = 5` iterations for manual test runs outside scheduled windows).
   - Acknowledges the message (`message.ack()`) once the window closes.

## 5. Database Upsert & Notifications (`syncSetSession`)

- **Upsert (`d2d3_records`):** Looks up `WHERE date = ${clock.date}`:
  - Updates `am_*` (with `is_am = 1`) or `pm_*` (with `is_pm = 1`) if a row for today already exists.
  - Inserts a new row with placeholders (`'--'`, `'---'`, `'-'`) for the opposite session if no row exists for today.
- **Discord (`notifyDiscord`):** Posts an embed with `Date (MMT)`, `Session Time`, `2D / 3D`, `SET Last`, and `SET Value` when `DISCORD_WEBHOOK_URL` is configured.
- **Cache Refresh (`refreshCaches`):** Updates `/api/records/latest?mode=frozen` and deletes `/api/records` in `caches.default`.

## 6. Pagination & Filtering (`GET /api/records`)

Supports parameterized filtering and pagination cached via canonicalized query URLs (`max-age=ALL_CACHE_TTL`, default `300`s):

- **Pagination:** `page` (1-based, default `1`), `limit` (`1..100`, default `20`).
- **Relative Period (`period`):**
  - `week`: current ISO week (`Monday`–`Sunday`) anchored to current `Asia/Yangon` date.
  - `month`: current calendar month anchored to current `Asia/Yangon` date.
  - `year`: current calendar year anchored to current `Asia/Yangon` date.
- **Explicit Calendar Filters:** `year` (`YYYY`), `month` (`1..12`, defaults to current Yangon year if `year` and `period=year` are omitted).
- **Session Filter (`session`):** `am` (`is_am = 1`) or `pm` (`is_pm = 1`).
