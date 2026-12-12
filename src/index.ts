import { Hono } from 'hono';
import { neon } from '@neondatabase/serverless';
import { syncSetSession } from './set-sync';
import { detectSession, getYangonClock, sleep } from './time';
import type { D2D3Row, Env, SessionType, SyncQueueMessage } from './types';

const INITIAL_DELAY_MS = 30_000;
const POLL_INTERVAL_MS = 3_000;
const MANUAL_TEST_MAX_ITERATIONS = 5;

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
	const cacheKey = new Request(c.req.url, { method: 'GET' });
	const cached = await cache.match(cacheKey);
	if (cached) return cached;

	const sql = neon(c.env.DATABASE_URL);
	const rows = (await sql`
		SELECT * FROM d2d3_records ORDER BY date DESC, id DESC LIMIT 1
	`) as D2D3Row[];

	const ttl = Number(c.env.LATEST_CACHE_TTL || 3600);
	const res = new Response(JSON.stringify({ data: rows[0] ?? null, cachedAt: new Date().toISOString() }), {
		status: 200,
		headers: {
			'Content-Type': 'application/json',
			'Cache-Control': `public, max-age=${ttl}`,
		},
	});

	c.executionCtx.waitUntil(cache.put(cacheKey, res.clone()));
	return res;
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
