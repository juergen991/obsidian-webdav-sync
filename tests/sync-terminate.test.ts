import { describe, expect, it } from 'vitest';
import type { SyncRunSnapshot } from '~/events';
import { createQueuedSyncRunSnapshot } from '~/events';
import finalizeSyncRun from '~/events/sync-terminate';
import { SyncRunKind } from '~/types';

function makeRun(): SyncRunSnapshot {
	return createQueuedSyncRunSnapshot({
		runId: 'test',
		runKind: SyncRunKind.normal,
		sources: ['interval'],
		trigger: 'interval',
	});
}

describe('finalizeSyncRun → createSyncErrorSummary', () => {
	it('classifies ECONNREFUSED as retryable', () => {
		const run = finalizeSyncRun(makeRun(), {
			error: new Error('connect ECONNREFUSED 127.0.0.1:8080'),
			stage: 'failed',
		});
		expect(run.errorSummary?.isRetryable).toBe(true);
	});

	it('classifies generic errors as non-retryable and passes caller-built summary through', () => {
		const run1 = finalizeSyncRun(makeRun(), {
			error: new Error('Unauthorized'),
			stage: 'failed',
		});
		expect(run1.errorSummary?.isRetryable).toBe(false);

		const run2 = finalizeSyncRun(makeRun(), {
			patch: { errorSummary: { isRetryable: false, message: 'partial' } },
			stage: 'failed',
		});
		expect(run2.errorSummary).toEqual({ isRetryable: false, message: 'partial' });
	});
});
