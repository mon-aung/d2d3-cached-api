import { Hono } from 'hono';
import { neon } from '@neondatabase/serverless';
import { syncSetSession } from './set-sync';
import { detectSession, getYangonClock, sleep } from './time';
import type { D2D3Row, Env, SessionType, SyncQueueMessage } from './types';
import { fetchAndParseSet, syncSetSession } from './set-sync';
import { detectSession, getLatestReadMode, getYangonClock, sleep } from './time';
import type { D2D3Row, Env, SessionType, SyncQueueMessage } from './types';

const INITIAL_DELAY_MS = 30_000;
const POLL_INTERVAL_MS = 3_000;
const MANUAL_TEST_MAX_ITERATIONS = 5;
const LIVE_CACHE_SECONDS = 2; // Set to 1 for 1s cache updates, or 5 for 5s cache updates

const app = new Hono<{ Bindings: Env }>();

app.use('/api/records/sync', async (c, next) => {
	const providedKey = c.req.header('x-api-key');
	if (!c.env.X_API_KEY || providedKey !== c.env.X_API_KEY) {
		return c.json({ error: 'Unauthorized' }, 401);
	}
	await next();
});

app.get('/health', (c) => c.json({ status: 'ok', timestamp: Date.now() }));

app.get('/api/records/latest', async (c) => {
	const cache = caches.default;
	const clock = getYangonClock();
	const mode = getLatestReadMode(clock);
	const frozenCacheKey = new Request(new URL('/api/records/latest?mode=frozen', c.req.url).toString(), { method: 'GET' });

	// 1. 12:00:00–12:01:07 & 16:29:00–16:30:07 -> store on DB and update cache on every request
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
						yangonTime: `${clock.date} ${clock.time}`,
						cachedAt: new Date().toISOString(),
					},
					200,
				);
			} catch (err) {
				console.error('sync-window write failed, falling back to frozen cache:', err);
			}
		}

		const cached = await cache.match(frozenCacheKey);
		if (cached) return cached;
	}

	// 2. 12:01:08–13:00:00 & 16:30:08–17:30:00 -> return the cached result from the sync window
	if (mode === 'frozen') {
		const cached = await cache.match(frozenCacheKey);
		if (cached) return cached;

		// Cache miss fallback: read from DB (no write) and populate ?mode=frozen cache
		const sql = neon(c.env.DATABASE_URL);
		const rows = (await sql`
			SELECT * FROM d2d3_records ORDER BY date DESC, id DESC LIMIT 1
		`) as D2D3Row[];

		const ttl = Number(c.env.LATEST_CACHE_TTL || 3600);
		const fallbackRes = new Response(
			JSON.stringify({
				data: rows[0] ?? null,
				source: 'db-readonly-fallback',
				mode,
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

		c.executionCtx.waitUntil(cache.put(frozenCacheKey, fallbackRes.clone()));
		return fallbackRes;
	}

	// 3. Otherwise -> live scrape from set.or.th, cache for 1–5s, do NOT store on DB
	const liveCacheKey = new Request(new URL('/api/records/latest?mode=live-cache', c.req.url).toString(), { method: 'GET' });

	const cachedLive = await cache.match(liveCacheKey);
	if (cachedLive) return cachedLive;

	try {
		const parsed = await fetchAndParseSet();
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
				},
				source: 'set-live-cache',
				mode,
				cacheTtlSeconds: LIVE_CACHE_SECONDS,
				yangonTime: `${clock.date} ${clock.time}`,
				cachedAt: new Date().toISOString(),
			}),
			{
				status: 200,
				headers: {
					'Content-Type': 'application/json',
					'Cache-Control': `public, max-age=${LIVE_CACHE_SECONDS}`,
				},
			},
		);

		c.executionCtx.waitUntil(cache.put(liveCacheKey, liveRes.clone()));
		return liveRes;
	} catch (err) {
		console.error('Live SET scrape failed, falling back to latest DB row:', err);

		const sql = neon(c.env.DATABASE_URL);
		const rows = (await sql`
			SELECT * FROM d2d3_records ORDER BY date DESC, id DESC LIMIT 1
		`) as D2D3Row[];

		return c.json(
			{
				data: rows[0] ?? null,
				source: 'db-error-fallback',
				mode,
				yangonTime: `${clock.date} ${clock.time}`,
				cachedAt: new Date().toISOString(),
			},
			200,
		);
	}
});

app.get('/api/records', async (c) => {
	const cache = caches.default;
	const cacheKey = new Request(c.req.url, { method: 'GET' });
	const cached = await cache.match(cacheKey);
	if (cached) return cached;

	const sql = neon(c.env.DATABASE_URL);
	const rows = (await sql`
		SELECT * FROM d2d3_records ORDER BY date DESC, id DESC
	`) as D2D3Row[];

	const ttl = Number(c.env.ALL_CACHE_TTL || 300);
	const res = c.json({ count: rows.length, data: rows, cachedAt: new Date().toISOString() }, 200, {
		'Cache-Control': `public, max-age=${ttl}`,
	});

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
	console.error('Worker error:', err);
	return c.json({ error: err instanceof Error ? err.message : 'Internal Server Error' }, 500);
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
