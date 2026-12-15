import { Hono } from 'hono';
import { neon } from '@neondatabase/serverless';
import { syncSetSession } from './set-sync';
import { detectSession, getYangonClock, sleep } from './time';
import { coalesce, isUpstreamOpen, tripUpstreamCircuit } from './concurrency';
import { fetchAndParseSet, syncSetSession, toLivePayload } from './set-sync';
import { detectSession, getLatestReadMode, getYangonClock } from './time';
import type { D2D3Row, Env, SessionType } from './types';

const INITIAL_DELAY_MS = 30_000;
const POLL_INTERVAL_MS = 3_000;
const MANUAL_TEST_MAX_ITERATIONS = 5;
const LIVE_CACHE_SECONDS = 2; // Set to 1 for 1s cache updates, or 5 for 5s cache updates
const LIVE_SWR_SECONDS = 12;

const app = new Hono<{ Bindings: Env }>();

app.use('/api/records/sync', async (c, next) => {
	const providedKey = c.req.header('x-api-key');
	if (!c.env.X_API_KEY || providedKey !== c.env.X_API_KEY) {
		return c.json({ error: 'Unauthorized' }, 401);
	}
	await next();
});

app.get('/health', (c) => c.json({ status: 'ok', timestamp: Date.now() }));

app.get('/api/records/today', async (c) => {
	const cache = caches.default;
	const clock = getYangonClock();
	const mode = getLatestReadMode(clock);
	const todayCacheKey = new Request(new URL(`/api/records/today?date=${clock.date}`, c.req.url).toString(), { method: 'GET' });

	// 1. During active sync windows (12:00:00–12:01:07 & 16:29:00–16:30:07), write DB + refresh cache
	if (mode === 'sync-window') {
		const session = detectSession(clock);
		if (session) {
			try {
				const saved = await syncSetSession(c.env, session, clock, c.req.url);
				return c.json(
					{
						data: saved,
						source: 'db-synced',
						mode,
						date: clock.date,
						yangonTime: `${clock.date} ${clock.time}`,
						cachedAt: new Date().toISOString(),
					},
					200,
				);
			} catch (err) {
				console.error('today sync-window write failed, falling back to cache:', err);
			}
		}
	}

	// 2. Serve cached today record if present
	const cached = await cache.match(todayCacheKey);
	if (cached) return cached;

	// 3. Cache miss: query ONLY today's date from DB (no live scrape; return data: null if empty)
	const sql = neon(c.env.DATABASE_URL);
	const rows = (await sql`
		SELECT *
		FROM d2d3_records
		WHERE date = ${clock.date}
		LIMIT 1
	`) as D2D3Row[];

	const todayRow = rows[0] ?? null;
	// Use short TTL (e.g., 15s) when empty so newly synced data appears quickly; full TTL once populated
	const ttl = todayRow ? Number(c.env.LATEST_CACHE_TTL || 3600) : 15;

	const res = new Response(
		JSON.stringify({
			data: todayRow,
			source: todayRow ? 'db-today' : 'db-today-empty',
			mode,
			date: clock.date,
			yangonTime: `${clock.date} ${clock.time}`,
			cachedAt: new Date().toISOString(),
		}),
		{
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': `public, max-age=${ttl}`,
			},
		},
	);

	c.executionCtx.waitUntil(cache.put(todayCacheKey, res.clone()));
	return res;
});

app.get('/api/records/live', async (c) => {
	const cache = caches.default;
	const clock = getYangonClock();
	const mode = getLatestReadMode(clock);

	// Date-scoped frozen key prevents serving yesterday's frozen entry across midnight
	const frozenCacheKey = new Request(new URL(`/api/records/live?mode=frozen&date=${clock.date}`, c.req.url).toString(), { method: 'GET' });

	// 1. Sync Window: coalesce DB writes across concurrent requests
	if (mode === 'sync-window') {
		const session = detectSession(clock);
		if (session) {
			try {
				const saved = await coalesce(`sync:${clock.date}:${session}`, () => syncSetSession(c.env, session, clock, c.req.url));
				return c.json(
					{
						data: toLivePayload(saved, clock),
						source: 'db-synced',
						mode,
						date: clock.date,
						yangonTime: `${clock.date} ${clock.time}`,
						cachedAt: new Date().toISOString(),
					},
					200,
				);
			} catch (err) {
				console.error('sync-window failed, serving today frozen cache if present:', err);
			}
		}

		const cached = await cache.match(frozenCacheKey);
		if (cached) return cached;
	}

	// 2. Frozen Window: serve today's edge cache; query ONLY today's date on cache miss
	if (mode === 'frozen') {
		const cached = await cache.match(frozenCacheKey);
		if (cached) return cached;

		const todayRow = await coalesce(`db:today:${clock.date}`, async () => {
			const sql = neon(c.env.DATABASE_URL);
			const rows = (await sql`
				SELECT *
				FROM d2d3_records
				WHERE date = ${clock.date}
				LIMIT 1
			`) as D2D3Row[];
			return rows[0] ?? null;
		});

		const ttl = todayRow ? Number(c.env.LATEST_CACHE_TTL || 3600) : 15;
		const frozenRes = new Response(
			JSON.stringify({
				data: toLivePayload(todayRow, clock),
				source: todayRow ? 'db-today-frozen' : 'db-today-empty',
				mode,
				date: clock.date,
				yangonTime: `${clock.date} ${clock.time}`,
				cachedAt: new Date().toISOString(),
			}),
			{
				status: 200,
				headers: {
					'Content-Type': 'application/json',
					'Cache-Control': `public, max-age=${ttl}, stale-while-revalidate=30`,
				},
			},
		);

		c.executionCtx.waitUntil(cache.put(frozenCacheKey, frozenRes.clone()));
		return frozenRes;
	}

	// 3. Live-Cache Window: edge cache + singleflight scrape + today-only DB fallback (never yesterday, never 503)
	const liveCacheKey = new Request(new URL(`/api/records/live?mode=live-cache&date=${clock.date}`, c.req.url).toString(), {
		method: 'GET',
	});

	const cachedLive = await cache.match(liveCacheKey);
	if (cachedLive) return cachedLive;

	try {
		if (!isUpstreamOpen()) {
			throw new Error('Upstream circuit open (cooldown active)');
		}

		const parsed = await coalesce('set:live-scrape', () => fetchAndParseSet());
		const sessionHint: SessionType = clock.secondsSinceMidnight < 13 * 3600 ? 'am' : 'pm';

		const liveRes = new Response(
			JSON.stringify({
				data: {
					date: clock.date,
					day: clock.day,
					session: sessionHint,
					time: clock.time,
					d2: parsed.d2,
					d3: parsed.d3,
					set_last: parsed.setLast,
					set_value: parsed.setValue,
					market_status: parsed.marketStatus,
					is_market_open: parsed.isMarketOpen,
				},
				source: 'set-live-cache',
				mode,
				date: clock.date,
				cacheTtlSeconds: LIVE_CACHE_SECONDS,
				yangonTime: `${clock.date} ${clock.time}`,
				cachedAt: new Date().toISOString(),
			}),
			{
				status: 200,
				headers: {
					'Content-Type': 'application/json',
					'Cache-Control': `public, max-age=${LIVE_CACHE_SECONDS}, stale-while-revalidate=${LIVE_SWR_SECONDS}`,
				},
			},
		);

		c.executionCtx.waitUntil(cache.put(liveCacheKey, liveRes.clone()));
		return liveRes;
	} catch (err) {
		console.error('Live scrape skipped/failed, checking today-only DB row:', err);
		if (isUpstreamOpen()) {
			tripUpstreamCircuit(30_000);
		}

		const todayRow = await coalesce(`db:today:${clock.date}`, async () => {
			const sql = neon(c.env.DATABASE_URL);
			const rows = (await sql`
				SELECT *
				FROM d2d3_records
				WHERE date = ${clock.date}
				LIMIT 1
			`) as D2D3Row[];
			return rows[0] ?? null;
		});

		const fallbackRes = new Response(
			JSON.stringify({
				data: toLivePayload(todayRow, clock),
				source: todayRow ? 'db-today-fallback' : 'db-today-empty',
				mode,
				date: clock.date,
				yangonTime: `${clock.date} ${clock.time}`,
				cachedAt: new Date().toISOString(),
			}),
			{
				status: 200,
				headers: {
					'Content-Type': 'application/json',
					'Cache-Control': 'public, max-age=5, stale-while-revalidate=10',
				},
			},
		);

		c.executionCtx.waitUntil(cache.put(liveCacheKey, fallbackRes.clone()));
		return fallbackRes;
	}
});

//sample request
// /api/records ? period = week & page=1 & limit=10
// /api/records?period=month&session=am
// / api / records ? year = 2026 & month=12 & session=pm & page=1 & limit=20
// /api/records?year=2026&page=2&limit=50

app.get('/api/records', async (c) => {
	const cache = caches.default;
	const url = new URL(c.req.url);

	// Parse & sanitize pagination
	const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
	const limit = Math.min(100, Math.max(1, Number.parseInt(url.searchParams.get('limit') || '20', 10) || 20));
	const offset = (page - 1) * limit;

	// Parse & sanitize filters
	const rawPeriod = url.searchParams.get('period')?.toLowerCase();
	const period = rawPeriod === 'week' || rawPeriod === 'month' || rawPeriod === 'year' ? rawPeriod : undefined;

	const rawSession = url.searchParams.get('session')?.toLowerCase();
	const session = rawSession === 'am' || rawSession === 'pm' ? rawSession : undefined;

	const rawYear = url.searchParams.get('year');
	const year = rawYear && /^\d{4}$/.test(rawYear) ? Number.parseInt(rawYear, 10) : undefined;

	const rawMonth = url.searchParams.get('month');
	const month = rawMonth && /^(0?[1-9]|1[0-2])$/.test(rawMonth) ? Number.parseInt(rawMonth, 10) : undefined;

	// Build canonical cache key so parameter order doesn't miss cache
	const canonicalUrl = new URL(`${url.origin}${url.pathname}`);
	canonicalUrl.searchParams.set('page', String(page));
	canonicalUrl.searchParams.set('limit', String(limit));
	if (period) canonicalUrl.searchParams.set('period', period);
	if (session) canonicalUrl.searchParams.set('session', session);
	if (year) canonicalUrl.searchParams.set('year', String(year));
	if (month) canonicalUrl.searchParams.set('month', String(month));

	const cacheKey = new Request(canonicalUrl.toString(), { method: 'GET' });
	const cached = await cache.match(cacheKey);
	if (cached) return cached;

	const clock = getYangonClock(); // YYYY-MM-DD in Asia/Yangon
	const sql = neon(c.env.DATABASE_URL);

	// Dynamic WHERE clauses with parameterized values
	const conditions: string[] = [];
	const params: unknown[] = [];

	if (session === 'am') {
		conditions.push('is_am = 1');
	} else if (session === 'pm') {
		conditions.push('is_pm = 1');
	}

	if (period === 'week') {
		// Current ISO week (Monday–Sunday) anchored to Asia/Yangon date
		params.push(clock.date);
		conditions.push(`date >= date_trunc('week', $${params.length}::date)::date`);
		conditions.push(`date < (date_trunc('week', $${params.length}::date) + interval '7 days')::date`);
	} else if (period === 'month') {
		params.push(clock.date);
		conditions.push(`date_trunc('month', date) = date_trunc('month', $${params.length}::date)`);
	} else if (period === 'year') {
		params.push(clock.date);
		conditions.push(`date_trunc('year', date) = date_trunc('year', $${params.length}::date)`);
	}

	if (year !== undefined) {
		params.push(year);
		conditions.push(`EXTRACT(YEAR FROM date) = $${params.length}`);
	}

	if (month !== undefined) {
		params.push(month);
		conditions.push(`EXTRACT(MONTH FROM date) = $${params.length}`);
		// Default to current Yangon year if month is passed without explicit year or period
		if (year === undefined && period !== 'year') {
			const currentYangonYear = Number.parseInt(clock.date.slice(0, 4), 10);
			params.push(currentYangonYear);
			conditions.push(`EXTRACT(YEAR FROM date) = $${params.length}`);
		}
	}

	const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

	const countQuery = `SELECT COUNT(*)::int AS total FROM d2d3_records ${whereClause}`;
	const countRows = (await sql.query(countQuery, params)) as Array<{ total: number }>;
	const total = countRows[0]?.total ?? 0;

	const dataParams = [...params, limit, offset];
	const dataQuery = `
		SELECT *
		FROM d2d3_records
		${whereClause}
		ORDER BY date DESC, id DESC
		LIMIT $${dataParams.length - 1}
		OFFSET $${dataParams.length}
	`;
	const rows = (await sql.query(dataQuery, dataParams)) as D2D3Row[];

	const totalPages = Math.max(1, Math.ceil(total / limit));
	const ttl = Number(c.env.ALL_CACHE_TTL || 300);

	const res = c.json(
		{
			data: rows,
			pagination: {
				page,
				limit,
				total,
				totalPages,
				hasNext: page < totalPages,
				hasPrev: page > 1,
			},
			filters: {
				period: period ?? null,
				year: year ?? null,
				month: month ?? null,
				session: session ?? null,
			},
			cachedAt: new Date().toISOString(),
		},
		200,
		{
			'Cache-Control': `public, max-age=${ttl}`,
		},
	);

	c.executionCtx.waitUntil(cache.put(cacheKey, res.clone()));
	return res;
});

app.post('/api/records/sync', async (c) => {
	const requested = c.req.query('session') as SessionType | undefined;
	const manualSession = requested === 'am' || requested === 'pm' ? requested : undefined;

	const initialClock = getYangonClock();
	const initialSession = manualSession ?? detectSession(initialClock);

	if (!initialSession) {
		return c.json(
			{
				error: 'Outside AM/PM schedule window',
				yangonTime: `${initialClock.date} ${initialClock.time}`,
			},
			400,
		);
	}

	await c.env.SYNC_QUEUE.send({
		session: initialSession,
		manualSession,
		originUrl: c.req.url,
	});

	return c.json(
		{
			accepted: true,
			queued: true,
			session: initialSession,
			yangonTime: `${initialClock.date} ${initialClock.time}`,
		},
		202,
	);
});

app.onError((err, c) => {
	console.error('Unhandled Worker error:', err);
	return c.json(
		{
			error: 'Internal server error',
			message: err instanceof Error ? err.message : 'Unknown error',
		},
		500,
	);
});

export default {
	fetch: app.fetch,
	async queue(batch: MessageBatch<SyncQueueMessage>, env: Env): Promise<void> {
		for (const message of batch.messages) {
			const { manualSession, originUrl } = message.body;

			await sleep(INITIAL_DELAY_MS);

			let clock = getYangonClock();
			const scheduledSession = detectSession(clock);
			let activeSession: SessionType | null = scheduledSession ?? manualSession ?? null;
			let iterations = 0;

			while (activeSession) {
				try {
					await syncSetSession(env, activeSession, clock, originUrl);
				} catch (err) {
					console.error('syncSetSession loop error:', err);
				}

				iterations += 1;
				if (!scheduledSession && iterations >= MANUAL_TEST_MAX_ITERATIONS) {
					break;
				}

				await sleep(POLL_INTERVAL_MS);

				clock = getYangonClock();
				const nextScheduled = detectSession(clock);
				activeSession = nextScheduled ?? (manualSession ? manualSession : null);
				console.log('while-session', `${activeSession} , ${clock.time}`);
			}

			message.ack();
		}
	},
};
