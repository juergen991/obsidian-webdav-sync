import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncRunSnapshot } from '~/events';
import type SyncExecutorService from '~/services/sync-executor.service';
import type { SyncExecutionResult } from '~/services/sync-executor.service';
import SyncSchedulerService from '~/services/sync-scheduler.service';
import { SyncRunKind } from '~/types';

function makeRun(
	stage: SyncRunSnapshot['stage'],
	overrides: Partial<SyncRunSnapshot> = {},
): SyncRunSnapshot {
	return {
		progressSummary: { completed: [], completedTasks: 0, totalTasks: 0 },
		runId: 'r',
		runKind: SyncRunKind.normal,
		sources: ['interval'],
		stage,
		timestamps: { queuedAt: Date.now(), updatedAt: Date.now() },
		trigger: 'interval',
		...overrides,
	};
}

// Minimal harness: the scheduler under test only touches these plugin
// surfaces from requestSync/flush. start() is never called → no need to
// mock workspace/vault/registerEvent/addStatusBarItem.
function bed() {
	const executeSync = vi.fn<() => Promise<SyncExecutionResult>>().mockResolvedValue({
		executed: false,
	});
	const observabilityService = {
		clearBackoffStatus: vi.fn(),
		setBackoffStatus: vi.fn(),
	};
	const settings = {
		backoffRetry: { enabled: true, value: 10_000 },
	};
	const plugin = { isSyncing: false, observabilityService, settings };
	const scheduler = new SyncSchedulerService(
		plugin as never,
		{ executeSync } as unknown as SyncExecutorService,
	);
	return { executeSync, plugin, scheduler };
}

const retryableFail = (): SyncRunSnapshot =>
	makeRun('failed', { errorSummary: { isRetryable: true, message: 'ECONNREFUSED' } });
const nonRetryableFail = (): SyncRunSnapshot =>
	makeRun('failed', { errorSummary: { isRetryable: false, message: 'Unauthorized' } });

describe('SyncSchedulerService backoff', () => {
	beforeEach(() => {
		// sleep/wait-until call window.setTimeout; alias window to globalThis so
		// vitest's fake timers (which patch globalThis) also drive window.* APIs.
		(globalThis as { window?: unknown }).window = globalThis;
		vi.useFakeTimers();
		vi.setSystemTime(0);
	});
	afterEach(() => {
		vi.useRealTimers();
		delete (globalThis as { window?: unknown }).window;
	});

	it('exposes nextAllowedSyncTime = 0 initially', () => {
		expect(bed().scheduler.backoffNextAllowedSyncTime).toBe(0);
	});

	it('sets nextAllowedSyncTime and calls setBackoffStatus after a retryable failure', async () => {
		const { scheduler, executeSync, plugin } = bed();
		executeSync.mockResolvedValueOnce({ executed: false, run: retryableFail() });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBe(10_000);
		expect(plugin.observabilityService.setBackoffStatus).toHaveBeenCalledWith(10_000);
	});

	it('non-retryable failure does not set backoff state', async () => {
		const { scheduler, executeSync, plugin } = bed();
		executeSync.mockResolvedValueOnce({ executed: false, run: nonRetryableFail() });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBe(0);
		expect(plugin.observabilityService.setBackoffStatus).not.toHaveBeenCalled();
	});

	it('cancelled run does not change backoff state', async () => {
		const { scheduler, executeSync, plugin } = bed();
		executeSync.mockResolvedValueOnce({ executed: false, run: makeRun('cancelled') });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBe(0);
		expect(plugin.observabilityService.setBackoffStatus).not.toHaveBeenCalled();
	});

	it('completed run resets backoff state', async () => {
		const { scheduler, executeSync } = bed();
		executeSync.mockResolvedValueOnce({ executed: true, run: makeRun('completed') });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBe(0);
	});

	it('completed_noop run resets backoff state', async () => {
		const { scheduler, executeSync } = bed();
		executeSync.mockResolvedValueOnce({ executed: false, run: retryableFail() });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBeGreaterThan(0);

		executeSync.mockResolvedValueOnce({ executed: true, run: makeRun('completed_noop') });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'manual' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBe(0);
	});

	it('does not increment when the setting is disabled', async () => {
		const { scheduler, executeSync, plugin } = bed();
		plugin.settings.backoffRetry.enabled = false;
		executeSync.mockResolvedValueOnce({ executed: false, run: retryableFail() });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBe(0);
		expect(plugin.observabilityService.setBackoffStatus).not.toHaveBeenCalled();
	});

	it('blocks subsequent automatic requests during the backoff window', async () => {
		const { scheduler, executeSync } = bed();
		executeSync.mockResolvedValueOnce({ executed: false, run: retryableFail() });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(executeSync).toHaveBeenCalledTimes(1);

		const blocked = await scheduler.requestSync({
			runKind: SyncRunKind.normal,
			source: 'realtime',
		});
		expect(blocked).toBe(false);
		expect(executeSync).toHaveBeenCalledTimes(1);
	});

	it('drops automatic requests that race in during a failing flush (flush re-check)', async () => {
		const { scheduler, executeSync } = bed();
		let resolveExec: (value: SyncExecutionResult) => void = () => {};
		executeSync.mockReturnValueOnce(
			new Promise<SyncExecutionResult>((resolve) => {
				resolveExec = resolve;
			}),
		);
		const a = scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		// Let flush() start and reach its await on executeSync before b is enqueued.
		await Promise.resolve();
		await Promise.resolve();
		const b = scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'realtime' });
		resolveExec({ executed: false, run: retryableFail() });
		await vi.runAllTimersAsync();
		expect(await a).toBe(false);
		expect(await b).toBe(false);
		expect(executeSync).toHaveBeenCalledTimes(1);
	});

	it('manual sync clears state, calls clearBackoffStatus, and runs immediately', async () => {
		const { scheduler, executeSync, plugin } = bed();
		executeSync.mockResolvedValueOnce({ executed: false, run: retryableFail() });
		await scheduler.requestSync({ runKind: SyncRunKind.normal, source: 'interval' });
		await vi.runAllTimersAsync();
		expect(scheduler.backoffNextAllowedSyncTime).toBeGreaterThan(0);

		executeSync.mockResolvedValueOnce({ executed: true, run: makeRun('completed') });
		const ran = await scheduler.requestSync({
			runKind: SyncRunKind.normal,
			source: 'manual',
		});
		await vi.runAllTimersAsync();
		expect(ran).toBe(true);
		expect(scheduler.backoffNextAllowedSyncTime).toBe(0);
		expect(plugin.observabilityService.clearBackoffStatus).toHaveBeenCalled();
	});
});
