import type { SessionType, YangonClock } from './types';

export type LatestReadMode = 'sync-window' | 'frozen' | 'live-cache';

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export function getYangonClock(now = new Date()): YangonClock {
	const parts = new Intl.DateTimeFormat('en-CA', {
		timeZone: 'Asia/Yangon',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: false,
	}).formatToParts(now);

	const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
	const date = `${map.year}-${map.month}-${map.day}`;
	const hour = Number(map.hour === '24' ? '0' : map.hour);
	const minute = Number(map.minute);
	const second = Number(map.second);
	const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
	const secondsSinceMidnight = hour * 3600 + minute * 60 + second;

	const weekdayName = new Intl.DateTimeFormat('en-US', {
		timeZone: 'Asia/Yangon',
		weekday: 'long',
	}).format(now);

	const weekdayShort = new Intl.DateTimeFormat('en-US', {
		timeZone: 'Asia/Yangon',
		weekday: 'short',
	}).format(now);

	const isWeekday = !['Sat', 'Sun'].includes(weekdayShort);

	return {
		day: weekdayName,
		date,
		time,
		secondsSinceMidnight,
		isWeekday,
	};
}

export function toSeconds(hms: string): number {
	const [h, m, s] = hms.split(':').map(Number);
	return h * 3600 + m * 60 + s;
}

export function detectSession(clock: YangonClock): SessionType | null {
	if (!clock.isWeekday) return null;

	const amStart = toSeconds('12:00:00');
	const amEnd = toSeconds('12:01:07');
	if (clock.secondsSinceMidnight >= amStart && clock.secondsSinceMidnight <= amEnd) {
		return 'am';
	}

	const pmStart = toSeconds('16:29:00');
	const pmEnd = toSeconds('16:30:07');
	if (clock.secondsSinceMidnight >= pmStart && clock.secondsSinceMidnight <= pmEnd) {
		return 'pm';
	}

	return null;
}

export function getLatestReadMode(clock: YangonClock): LatestReadMode {
	if (!clock.isWeekday) return 'live-cache';

	const s = clock.secondsSinceMidnight;

	// 1. Active DB + Cache sync windows: 12:00:00–12:01:07 and 16:29:00–16:30:07
	if ((s >= toSeconds('12:00:00') && s <= toSeconds('12:01:07')) || (s >= toSeconds('16:29:00') && s <= toSeconds('16:30:07'))) {
		return 'sync-window';
	}

	// 2. Post-sync frozen windows: 12:01:08–13:00:00 and 16:30:08–17:30:00
	if ((s >= toSeconds('12:01:08') && s <= toSeconds('13:00:00')) || (s >= toSeconds('16:30:08') && s <= toSeconds('17:30:00'))) {
		return 'frozen';
	}

	// 3. All other times: live scrape from set.or.th with 1–5s edge cache, no DB write
	return 'live-cache';
}
