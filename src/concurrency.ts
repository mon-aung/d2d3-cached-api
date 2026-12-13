// In-flight promise deduplication per isolate (singleflight)
const inFlight = new Map<string, Promise<unknown>>();

export function coalesce<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const existing = inFlight.get(key) as Promise<T> | undefined;
	if (existing) return existing;

	const promise = fn().finally(() => {
		inFlight.delete(key);
	});

	inFlight.set(key, promise);
	return promise;
}

// Lightweight upstream circuit breaker for set.or.th
let upstreamBlockedUntil = 0;

export function isUpstreamOpen(): boolean {
	return Date.now() >= upstreamBlockedUntil;
}

export function tripUpstreamCircuit(cooldownMs = 30_000): void {
	upstreamBlockedUntil = Date.now() + cooldownMs;
}