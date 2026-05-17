import { describe, expect, it } from 'vitest';
import computeBackoffDelay, { BACKOFF_MAX_DELAY_MS } from '~/utils/compute-backoff-delay';

describe('computeBackoffDelay', () => {
	it('returns 0 for iteration 0 or negative', () => {
		expect(computeBackoffDelay(0, 10_000)).toBe(0);
		expect(computeBackoffDelay(-3, 10_000)).toBe(0);
	});

	it('doubles per iteration with initial=10s', () => {
		expect(computeBackoffDelay(1, 10_000)).toBe(10_000);
		expect(computeBackoffDelay(2, 10_000)).toBe(20_000);
		expect(computeBackoffDelay(8, 10_000)).toBe(1_280_000);
	});

	it('caps at BACKOFF_MAX_DELAY_MS (30 min) and stays finite for huge iterations', () => {
		expect(BACKOFF_MAX_DELAY_MS).toBe(30 * 60 * 1000);
		expect(computeBackoffDelay(9, 10_000)).toBe(BACKOFF_MAX_DELAY_MS);
		const huge = computeBackoffDelay(10_000, 10_000);
		expect(Number.isFinite(huge)).toBe(true);
		expect(huge).toBe(BACKOFF_MAX_DELAY_MS);
	});

	it('respects a custom cap', () => {
		expect(computeBackoffDelay(10, 10_000, 60_000)).toBe(60_000);
	});
});
