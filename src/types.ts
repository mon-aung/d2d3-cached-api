export type SessionType = 'am' | 'pm';

export type SyncQueueMessage = {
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
	X_API_KEY: string;
}

export type D2D3Row = {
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

export type ParsedSetData = {
	setLast: string;
	setValue: string;
	d2: string;
	d3: string;
	marketStatus: string; // e.g., "Open", "Closed", "Pre-Open I", "Intermission"
	isMarketOpen: boolean;
};

export type YangonClock = {
	day: string;
	date: string;
	time: string;
	secondsSinceMidnight: number;
	isWeekday: boolean;
};
