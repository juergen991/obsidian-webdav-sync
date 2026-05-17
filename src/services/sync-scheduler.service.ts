import type { TAbstractFile } from 'obsidian';
import type WebDAVSyncPlugin from '~';
import type { SyncTrigger } from '~/events';
import { syncRun } from '~/events';
import { SyncRunKind } from '~/types';
import computeBackoffDelay from '~/utils/compute-backoff-delay';
import { buildRules, needIncludeFromGlobRules } from '~/utils/glob-match';
import logger from '~/utils/logger';
import waitUntil from '~/utils/wait-until';
import type {
	default as SyncExecutorService,
	SyncExecutionRequest,
	SyncExecutionResult,
	SyncOptions,
} from './sync-executor.service';

type SyncRequest = {
	requestedAt: number;
	source: SyncTrigger;
	resolve: (value: boolean) => void;
	reject: (reason?: unknown) => void;
} & SyncOptions;

export default class SyncSchedulerService {
	private readonly pendingRequests: Array<SyncRequest> = [];
	private isFlushing = false;
	private isScheduling = false;
	private realtimeSyncTimer?: number;
	private scheduledSyncTimer?: number;
	private startupSyncTimer?: number;
	private backoffIteration = 0;
	private nextAllowedSyncTime = 0;

	constructor(
		private readonly plugin: WebDAVSyncPlugin,
		private readonly syncExecutor: SyncExecutorService,
	) {}

	get settings() {
		return this.plugin.settings;
	}

	get backoffNextAllowedSyncTime(): number {
		return this.nextAllowedSyncTime;
	}

	requestSync(options: SyncOptions & { source: SyncTrigger }): Promise<boolean> {
		if (options.source === 'manual') {
			this.backoffIteration = 0;
			this.nextAllowedSyncTime = 0;
			this.plugin.observabilityService.clearBackoffStatus();
		} else if (
			this.settings.backoffRetry.enabled &&
			Date.now() < this.nextAllowedSyncTime
		) {
			return Promise.resolve(false);
		}

		return new Promise<boolean>((resolve, reject) => {
			this.pendingRequests.push({
				...options,
				reject,
				requestedAt: Date.now(),
				resolve,
			});
			void this.scheduleFlush();
		});
	}

	start() {
		// https://forum.obsidian.md/t/dont-dispatch-create-event-on-startup/50022/3
		this.plugin.app.workspace.onLayoutReady(() => {
			this.plugin.registerEvent(this.plugin.app.vault.on('create', this.onChange));
			this.plugin.registerEvent(this.plugin.app.vault.on('delete', this.onChange));
			this.plugin.registerEvent(this.plugin.app.vault.on('modify', this.onChange));
			this.plugin.registerEvent(this.plugin.app.vault.on('rename', this.onChange));
		});
		const schedule = () => {
			if (this.settings.scheduledSync.enabled) this.startScheduledSync();
		};
		if (this.settings.startupSync.enabled)
			this.startupSyncTimer = window.setTimeout(() => {
				void this.requestSync({
					runKind: SyncRunKind.normal,
					source: 'startup',
				}).finally(schedule);
			}, this.settings.startupSync.value);
		else schedule();
	}

	unload() {
		while (this.pendingRequests.length > 0) {
			const request = this.pendingRequests.shift();
			request?.resolve(false);
		}
		if (this.realtimeSyncTimer) {
			window.clearTimeout(this.realtimeSyncTimer);
			this.realtimeSyncTimer = undefined;
		}
		if (this.startupSyncTimer) {
			window.clearTimeout(this.startupSyncTimer);
			this.startupSyncTimer = undefined;
		}
		this.stopScheduledSync();
	}

	startScheduledSync() {
		if (this.scheduledSyncTimer) window.clearInterval(this.scheduledSyncTimer);
		this.scheduledSyncTimer = window.setInterval(
			() =>
				void this.requestSync({
					runKind: SyncRunKind.normal,
					source: 'interval',
				}),
			this.settings.scheduledSync.value,
		);
	}

	stopScheduledSync() {
		if (this.scheduledSyncTimer) {
			window.clearInterval(this.scheduledSyncTimer);
			this.scheduledSyncTimer = undefined;
		}
	}

	private readonly onChange = (file: TAbstractFile, old?: string) => {
		if (syncRun()?.stage === 'executing') return;
		const { fastRealtimeSync, realtimeSync, filterRules } = this.settings;
		if (!realtimeSync.enabled) return;

		const exclusions = buildRules(filterRules.exclusionRules);
		const inclusions = buildRules(filterRules.inclusionRules);
		if (
			!needIncludeFromGlobRules(file.path, inclusions, exclusions) &&
			!(old && needIncludeFromGlobRules(old, inclusions, exclusions))
		)
			return;

		if (this.realtimeSyncTimer) window.clearTimeout(this.realtimeSyncTimer);
		this.realtimeSyncTimer = window.setTimeout(
			() =>
				void this.requestSync({
					runKind: fastRealtimeSync ? SyncRunKind.fast : SyncRunKind.normal,
					source: 'realtime',
				}),
			this.settings.realtimeSync.value,
		);
	};

	private async scheduleFlush() {
		if (this.pendingRequests.length === 0 || this.isScheduling) return;

		this.isScheduling = true;
		if (this.isFlushing || this.plugin.isSyncing)
			await waitUntil(() => !this.isFlushing && !this.plugin.isSyncing);

		void this.flush();
		this.isScheduling = false;
	}

	private partitionByBackoff(batch: Array<SyncRequest>): {
		runnable: Array<SyncRequest>;
		blocked: Array<SyncRequest>;
	} {
		if (!this.settings.backoffRetry.enabled || Date.now() >= this.nextAllowedSyncTime)
			return { blocked: [], runnable: batch };
		const blocked: Array<SyncRequest> = [];
		const runnable: Array<SyncRequest> = [];
		for (const request of batch) {
			if (request.source === 'manual') runnable.push(request);
			else blocked.push(request);
		}
		return { blocked, runnable };
	}

	private updateBackoffFromResult(result: SyncExecutionResult): void {
		const run = result.run;
		if (!run) return;

		if (run.stage === 'completed' || run.stage === 'completed_noop') {
			this.backoffIteration = 0;
			this.nextAllowedSyncTime = 0;
			return;
		}

		if (
			run.stage === 'failed' &&
			run.errorSummary?.isRetryable === true &&
			this.settings.backoffRetry.enabled
		) {
			this.backoffIteration += 1;
			const delay = computeBackoffDelay(
				this.backoffIteration,
				this.settings.backoffRetry.value,
			);
			this.nextAllowedSyncTime = Date.now() + delay;
			logger.info(
				'Backoff active',
				{
					delayMs: delay,
					event: 'backoff_active',
					iteration: this.backoffIteration,
					nextAllowedSyncTime: this.nextAllowedSyncTime,
				},
				{ category: 'sync.lifecycle' },
			);
			// Drive the status-bar countdown from here (not from applyStatus): the
			// syncRun subscription fires inside finalizeSyncRun, before this code
			// runs, so reading nextAllowedSyncTime from applyStatus would yield a
			// stale value.
			this.plugin.observabilityService.setBackoffStatus(this.nextAllowedSyncTime);
		}
		// 'cancelled' or non-retryable 'failed' → leave state untouched
	}

	private reduceBatch(batch: Array<SyncRequest>): SyncExecutionRequest {
		const runKind = batch.some((request) => request.runKind === SyncRunKind.normal)
			? SyncRunKind.normal
			: SyncRunKind.fast;

		let trigger: SyncTrigger = 'realtime';
		if (batch.some((request) => request.source === 'manual')) trigger = 'manual';
		else if (batch.some((request) => request.source === 'startup')) trigger = 'startup';
		else if (batch.some((request) => request.source === 'interval')) trigger = 'interval';

		return {
			queuedAt: Date.now(),
			runId: crypto.randomUUID(),
			runKind,
			sources: [...new Set(batch.map((request) => request.source))],
			trigger,
		};
	}

	private async flush() {
		this.isFlushing = true;
		const batch = this.pendingRequests.splice(0, this.pendingRequests.length);
		const { runnable, blocked } = this.partitionByBackoff(batch);
		for (const request of blocked) request.resolve(false);

		if (runnable.length === 0) {
			this.isFlushing = false;
			return;
		}

		try {
			const result = await this.syncExecutor.executeSync(this.reduceBatch(runnable));
			this.updateBackoffFromResult(result);
			for (const request of runnable) request.resolve(result.executed);
		} catch (error) {
			for (const request of runnable) request.reject(error);
		} finally {
			this.isFlushing = false;
		}
	}
}
