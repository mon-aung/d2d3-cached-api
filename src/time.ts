import type { SessionType, YangonClock } from './types';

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
	if (clock.secondsSinceMidnight > amStart && clock.secondsSinceMidnight <= amEnd) {
		return 'am';
	}

	const pmStart = toSeconds('16:29:00');
	const pmEnd = toSeconds('16:30:07');
	if (clock.secondsSinceMidnight > pmStart && clock.secondsSinceMidnight <= pmEnd) {
		return 'pm';
	}

	//for testing
	// const pmStart1 = toSeconds('21:02:00');
	// const pmEnd1 = toSeconds('21:03:07');
	// if (clock.secondsSinceMidnight > pmStart1 && clock.secondsSinceMidnight <= pmEnd1) {
	// 	return 'pm';
	// }

	return null;
}
