export const BACKOFF_MAX_DELAY_MS = 30 * 60 * 1000;

export default function computeBackoffDelay(
	iteration: number,
	initialMs: number,
	capMs: number = BACKOFF_MAX_DELAY_MS,
): number {
	if (iteration <= 0) return 0;
	// Cap exponent so 2 ** exponent stays representable.
	const exponent = Math.min(iteration - 1, 30);
	return Math.min(initialMs * 2 ** exponent, capMs);
}
