import { Hono } from 'hono';
import { neon } from '@neondatabase/serverless';
import * as cheerio from 'cheerio';

type SyncQueueMessage = {
	session: SessionType;
	manualSession?: SessionType;
	originUrl: string;
};

export interface Env {
	DATABASE_URL: string;
	LATEST_CACHE_TTL: string;
	ALL_CACHE_TTL: string;
	DISCORD_WEBHOOK_URL?: string;
	SYNC_QUEUE: Queue<SyncQueueMessage>;
}

type SessionType = 'am' | 'pm';

type D2D3Row = {
	id: number;
	day: string;
	date: string;
	am_2d: string;
	pm_2d: string;
	am_3d: string;
	pm_3d: string;
	am_set: string;
	am_value: string;
	pm_set: string;
	pm_value: string;
	is_am: number;
	is_pm: number;
	am_time: string;
	pm_time: string;
	status: string;
	updated_at: string;
};

type ParsedSetData = {
	setLast: string;
	setValue: string;
	d2: string;
	d3: string;
};

type YangonClock = {
	day: string;
	date: string;
	time: string;
	secondsSinceMidnight: number;
	isWeekday: boolean;
};

const SET_OVERVIEW_URL = 'https://www.set.or.th/en/market/product/stock/overview';

const app = new Hono<{ Bindings: Env }>();

// function getYangonClock(now = new Date()): YangonClock {
// 	const parts = new Intl.DateTimeFormat('en-CA', {
// 		timeZone: 'Asia/Yangon',
// 		year: 'numeric',
// 		month: '2-digit',
// 		day: '2-digit',
// 		hour: '2-digit',
// 		minute: '2-digit',
// 		second: '2-digit',
// 		hour12: false,
// 	}).formatToParts(now);

// 	const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
// 	const date = `${map.year}-${map.month}-${map.day}`;
// 	const hour = Number(map.hour === '24' ? '0' : map.hour);
// 	const minute = Number(map.minute);
// 	const second = Number(map.second);
// 	const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
// 	const secondsSinceMidnight = hour * 3600 + minute * 60 + second;

// 	const weekdayName = new Intl.DateTimeFormat('en-US', {
// 		timeZone: 'Asia/Yangon',
// 		weekday: 'long',
// 	}).format(now);

// 	const weekdayShort = new Intl.DateTimeFormat('en-US', {
// 		timeZone: 'Asia/Yangon',
// 		weekday: 'short',
// 	}).format(now);

// 	const isWeekday = !['Sat', 'Sun'].includes(weekdayShort);

// 	return {
// 		day: weekdayName,
// 		date,
// 		time,
// 		secondsSinceMidnight,
// 		isWeekday,
// 	};
// }

// function toSeconds(hms: string): number {
// 	const [h, m, s] = hms.split(':').map(Number);
// 	return h * 3600 + m * 60 + s;
// }

// function detectSession(clock: YangonClock): SessionType | null {
// 	if (!clock.isWeekday) return null;

// 	const amStart = toSeconds('12:00:00');
// 	const amEnd = toSeconds('12:01:07');
// 	if (clock.secondsSinceMidnight > amStart && clock.secondsSinceMidnight <= amEnd) {
// 		return 'am';
// 	}

// 	const pmStart = toSeconds('16:29:00');
// 	const pmEnd = toSeconds('16:30:07');
// 	if (clock.secondsSinceMidnight > pmStart && clock.secondsSinceMidnight <= pmEnd) {
// 		return 'pm';
// 	}

// 	//for testing
// 	// const pmStart1 = toSeconds('20:08:00');
// 	// const pmEnd1 = toSeconds('20:09:07');
// 	// if (clock.secondsSinceMidnight > pmStart1 && clock.secondsSinceMidnight <= pmEnd1) {
// 	// 	return 'pm';
// 	// }

// 	return null;
// }

async function fetchAndParseSet(): Promise<ParsedSetData> {
	const res = await fetch(SET_OVERVIEW_URL, {
		headers: {
			'User-Agent': 'Mozilla/5.0 (compatible; D2D3Worker/1.0)',
		},
	});

	if (!res.ok) {
		throw new Error(`SET fetch failed with status ${res.status}`);
	}

	const html = await res.text();
	const $ = cheerio.load(html);

	const table = $('table').eq(1);
	const setRow = table.find('tbody').first().find('tr').eq(0);

	const setLast = setRow.find('td').eq(1).find('div').first().text().trim();
	const setValue = setRow.find('td').eq(7).find('div').first().text().trim();

	const decimalPart = setLast.split('.')[1] ?? '';
	const integerPart = setValue.split('.')[0] ?? '';

	if (decimalPart.length < 2 || integerPart.length < 1) {
		throw new Error(`Unexpected SET values: setLast="${setLast}", setValue="${setValue}"`);
	}

	const firstDigit = decimalPart[0];
	const secondDigit = decimalPart[1];
	const thirdDigit = integerPart[integerPart.length - 1];

	return {
		setLast,
		setValue,
		d2: `${secondDigit}${thirdDigit}`,
		d3: `${firstDigit}${secondDigit}${thirdDigit}`,
	};
}

async function notifyDiscord(webhookUrl: string | undefined, title: string, row: D2D3Row, session: SessionType): Promise<void> {
	if (!webhookUrl) return;

	const isAm = session === 'am';
	const d2 = isAm ? row.am_2d : row.pm_2d;
	const d3 = isAm ? row.am_3d : row.pm_3d;
	const setVal = isAm ? row.am_set : row.pm_set;
	const valueVal = isAm ? row.am_value : row.pm_value;
	const sessionTime = isAm ? row.am_time : row.pm_time;

	const payload = {
		content: title,
		embeds: [
			{
				color: isAm ? 0x2ecc71 : 0x3498db,
				fields: [
					{ name: 'Date (MMT)', value: `${row.date} (${row.day})`, inline: true },
					{ name: 'Session Time', value: sessionTime || '-', inline: true },
					{ name: '2D / 3D', value: `**${d2}** / **${d3}**`, inline: true },
					{ name: 'SET Last', value: setVal, inline: true },
					{ name: 'SET Value', value: valueVal, inline: true },
				],
				timestamp: new Date().toISOString(),
			},
		],
	};

	const res = await fetch(webhookUrl, {
		method: 'POST',
		headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify(payload),
	});

	if (!res.ok) {
		const errText = await res.text();
		throw new Error(`Discord webhook failed (${res.status}): ${errText}`);
	}
}

async function refreshCaches(
	env: Env,
	ctx: ExecutionContext,
	originUrl = 'https://d2d3-cached-api.monaung-cu.workers.dev',
	knownLatest?: D2D3Row | null,
): Promise<void> {
	const cache = caches.default;
	const latestKey = new Request(new URL('/api/records/latest', originUrl).toString(), { method: 'GET' });
	const allKey = new Request(new URL('/api/records', originUrl).toString(), { method: 'GET' });
	const ttl = Number(env.LATEST_CACHE_TTL || 3600);

	let latest = knownLatest;
	if (latest === undefined) {
		const sql = neon(env.DATABASE_URL);
		const rows = (await sql`
      SELECT *
      FROM d2d3_records
      ORDER BY date DESC, id DESC
      LIMIT 1
    `) as D2D3Row[];
		latest = rows[0] ?? null;
	}

	const latestResponse = new Response(
		JSON.stringify({
			data: latest,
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

	ctx.waitUntil(Promise.all([cache.put(latestKey, latestResponse), cache.delete(allKey)]));
}

async function syncSetSession(
	env: Env,
	ctx: ExecutionContext,
	session: SessionType,
	clock: YangonClock,
	originUrl?: string,
): Promise<D2D3Row> {
	const parsed = await fetchAndParseSet();
	const sql = neon(env.DATABASE_URL);

	const existingRows = (await sql`
    SELECT * FROM d2d3_records WHERE date = ${clock.date} LIMIT 1
  `) as D2D3Row[];

	let saved: D2D3Row;
	const actionLabel = session === 'am' ? 'Morning' : 'Evening';

	if (existingRows.length > 0) {
		const rows =
			session === 'am'
				? ((await sql`
            UPDATE d2d3_records
            SET
              am_2d = ${parsed.d2},
              am_3d = ${parsed.d3},
              is_am = 1,
              am_set = ${parsed.setLast},
              am_value = ${parsed.setValue},
              am_time = ${clock.time},
              updated_at = NOW()
            WHERE date = ${clock.date}
            RETURNING *
          `) as D2D3Row[])
				: ((await sql`
            UPDATE d2d3_records
            SET
              pm_2d = ${parsed.d2},
              pm_3d = ${parsed.d3},
              is_pm = 1,
              pm_set = ${parsed.setLast},
              pm_value = ${parsed.setValue},
              pm_time = ${clock.time},
              updated_at = NOW()
            WHERE date = ${clock.date}
            RETURNING *
          `) as D2D3Row[]);

		saved = rows[0];
		await notifyDiscord(
			env.DISCORD_WEBHOOK_URL,
			`${actionLabel} - Update (MMT) : ${clock.date} ${clock.time} (3D: ${parsed.d3})`,
			saved,
			session,
		);
	} else {
		const rows =
			session === 'am'
				? ((await sql`
            INSERT INTO d2d3_records (
              day, date,
              am_2d, pm_2d, am_3d, pm_3d,
              am_set, am_value, pm_set, pm_value,
              is_am, is_pm, am_time, pm_time, status
            )
            VALUES (
              ${clock.day}, ${clock.date},
              ${parsed.d2}, '--', ${parsed.d3}, '---',
              ${parsed.setLast}, ${parsed.setValue}, '-', '-',
              1, 0, ${clock.time}, '', 'active'
            )
            RETURNING *
          `) as D2D3Row[])
				: ((await sql`
            INSERT INTO d2d3_records (
              day, date,
              am_2d, pm_2d, am_3d, pm_3d,
              am_set, am_value, pm_set, pm_value,
              is_am, is_pm, am_time, pm_time, status
            )
            VALUES (
              ${clock.day}, ${clock.date},
              '--', ${parsed.d2}, '---', ${parsed.d3},
              '-', '-', ${parsed.setLast}, ${parsed.setValue},
              0, 1, '', ${clock.time}, 'active'
            )
            RETURNING *
          `) as D2D3Row[]);

		saved = rows[0];
		await notifyDiscord(
			env.DISCORD_WEBHOOK_URL,
			`${actionLabel} - Create (MMT) : ${clock.date} ${clock.time} (3D: ${parsed.d3})`,
			saved,
			session,
		);
	}

	await refreshCaches(env, ctx, originUrl, saved);
	return saved;
}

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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Optional manual trigger for testing (`?session=am` or `?session=pm`)
app.post('/api/records/sync', async (c) => {
	const requested = c.req.query('session') as SessionType | undefined;
	const manualSession = requested === 'am' || requested === 'pm' ? requested : undefined;

	const initialClock = getYangonClock();
	const initialSession = manualSession ?? detectSession(initialClock);

	if (!initialSession) {
		return c.json({ error: 'Outside AM/PM schedule window', yangonTime: `${initialClock.date} ${initialClock.time}` }, 400);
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
	async queue(batch: MessageBatch<SyncQueueMessage>, env: Env, ctx: ExecutionContext): Promise<void> {
		for (const message of batch.messages) {
			const { manualSession, originUrl } = message.body;

			await sleep(30 * 1000);

			let clock = getYangonClock();
			let session: SessionType | null = manualSession ?? detectSession(clock);

			while (session) {
				try {
					await syncSetSession(env, ctx, session, clock, originUrl);
				} catch (err) {
					console.error('syncSetSession loop error:', err);
				}

				await sleep(3000);

				clock = getYangonClock();
				session = manualSession ?? detectSession(clock);
				console.log('while-session', `${session} , ${clock.time}`);
			}

			message.ack();
		}
	},
};
