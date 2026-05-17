import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import formatTimeUntil from '~/utils/format-time-until';

const NOW = 1_700_000_000_000;

describe('formatTimeUntil', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it('uses seconds resolution under 60s, ceiling-rounds minutes/hours, clamps past to 0s', () => {
		expect(formatTimeUntil(NOW - 5000)).toBe('in 0s');
		expect(formatTimeUntil(NOW + 30_000)).toBe('in 30s');
		expect(formatTimeUntil(NOW + 90_000)).toBe('in 2 min');
		expect(formatTimeUntil(NOW + 2 * 60 * 60_000)).toBe('in 2h');
	});
});
