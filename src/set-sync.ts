import * as cheerio from 'cheerio';
import { neon } from '@neondatabase/serverless';
import type { D2D3Row, Env, ParsedSetData, SessionType, YangonClock } from './types';

const PAGE_URL = 'https://www.set.or.th/en/market/product/stock/overview';

export interface ParsedSetData {
	setLast: string;
	setValue: string;
	d2: string;
	d3: string;
	marketStatus: string;
	isMarketOpen: boolean;
}

function parseSetStatus(html: string): string | null {
	const script = html.match(/window\.__NUXT__=\(function\(([^)]*)\)([\s\S]*?)<\/script>/);
	if (!script) return null;
	const [, paramList, rest] = script;

	const end = rest.lastIndexOf('))');
	const params = paramList.split(',');

	// Find where the argument list starts: there must be one value per parameter
	let start = rest.lastIndexOf('}(', end);
	let args: string[] = [];
	while (start >= 0) {
		args = rest.slice(start + 2, end).match(/"(?:\\.|[^"\\])*"|[^,]+/g) ?? [];
		if (args.length === params.length) break;
		start = rest.lastIndexOf('}(', start - 1);
	}
	if (start < 0) return null;

	const vars = new Map(params.map((name, i) => [name, args[i]]));
	const resolve = (token: string): string | null => {
		const raw = vars.get(token) ?? token;
		return raw.startsWith('"') ? (JSON.parse(raw) as string) : null;
	};

	// Take the status from the SET index row only
	const rows = rest.slice(0, start).matchAll(/symbol:([^,{}]+),[^{}]*?marketStatus:([^,{}]+),/g);
	for (const [, symbol, status] of rows) {
		if (resolve(symbol) === 'SET') return resolve(status);
	}
	return null;
}

export async function fetchAndParseSet(): Promise<ParsedSetData> {
	const signal = AbortSignal.timeout(4_500);

	const res = await fetch(PAGE_URL, {
		headers: {
			'User-Agent': 'Mozilla/5.0 (compatible; D2D3SyncBot/1.0)',
			Accept: 'text/html',
		},
		signal: signal, // Fail fast after 4.5s so fallback responds cleanly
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

	const marketStatus = parseSetStatus(html);
	const isMarketOpen = marketStatus === null ? null : /^Open ?[12]$/i.test(marketStatus);

	return {
		setLast,
		setValue,
		d2: `${secondDigit}${thirdDigit}`,
		d3: `${firstDigit}${secondDigit}${thirdDigit}`,
		marketStatus,
		isMarketOpen,
	};
}

export async function notifyDiscord(webhookUrl: string | undefined, title: string, row: D2D3Row, session: SessionType): Promise<void> {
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

export async function refreshCaches(
	env: Env,
	originUrl = 'https://d2d3-cached-api.d2d3.workers.dev',
	knownLatest?: D2D3Row | null,
): Promise<void> {
	const cache = caches.default;
	const clock = getYangonClock();
	const ttl = Number(env.LATEST_CACHE_TTL || 3600);

	let latest = knownLatest;
	if (latest === undefined) {
		const sql = neon(env.DATABASE_URL);
		const rows = (await sql`
			SELECT *
			FROM d2d3_records
			WHERE date = ${clock.date}
			LIMIT 1
		`) as D2D3Row[];
		latest = rows[0] ?? null;
	}

	const todayKey = new Request(new URL(`/api/records/today?date=${clock.date}`, originUrl).toString(), { method: 'GET' });
	const frozenLiveKey = new Request(new URL(`/api/records/live?mode=frozen&date=${clock.date}`, originUrl).toString(), { method: 'GET' });
	const allKey = new Request(new URL('/api/records', originUrl).toString(), { method: 'GET' });

	const nowIso = new Date().toISOString();

	const todayResponse = new Response(
		JSON.stringify({
			data: latest,
			source: 'db-synced',
			date: clock.date,
			yangonTime: `${clock.date} ${clock.time}`,
			cachedAt: nowIso,
		}),
		{
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': `public, max-age=${ttl}`,
			},
		},
	);

	const frozenLiveResponse = new Response(
		JSON.stringify({
			data: toLivePayload(latest, clock),
			source: latest ? 'db-synced' : 'db-today-empty',
			mode: 'frozen',
			date: clock.date,
			yangonTime: `${clock.date} ${clock.time}`,
			cachedAt: nowIso,
		}),
		{
			status: 200,
			headers: {
				'Content-Type': 'application/json',
				'Cache-Control': `public, max-age=${ttl}, stale-while-revalidate=30`,
			},
		},
	);

	await Promise.all([cache.put(todayKey, todayResponse), cache.put(frozenLiveKey, frozenLiveResponse), cache.delete(allKey)]);
}

export async function syncSetSession(env: Env, session: SessionType, clock: YangonClock, originUrl?: string): Promise<D2D3Row> {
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

	await refreshCaches(env, originUrl, saved);
	return saved;
}

export interface LivePayload {
	date: string;
	day: string;
	session: SessionType;
	time: string;
	d2: string;
	d3: string;
	set_last: string;
	set_value: string;
}

export function toLivePayload(row: D2D3Row | null, clock: YangonClock): LivePayload | null {
	if (!row) return null;

	const hasPm = row.is_pm === 1 || (row.pm_2d && row.pm_2d !== '--');
	const usePm = hasPm || clock.secondsSinceMidnight >= 13 * 3600;

	return {
		date: row.date,
		day: row.day || clock.day,
		session: usePm ? 'pm' : 'am',
		time: (usePm ? row.pm_time : row.am_time) || clock.time,
		d2: (usePm ? row.pm_2d : row.am_2d) || '--',
		d3: (usePm ? row.pm_3d : row.am_3d) || '---',
		set_last: (usePm ? row.pm_set : row.am_set) || '-',
		set_value: (usePm ? row.pm_value : row.am_value) || '-',
	};
}
