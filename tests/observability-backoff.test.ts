import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// SyncProgressModal pulls in SolidJS JSX which vitest cannot transform without
// the dedicated plugin; we only exercise the status-bar lifecycle here.
vi.mock('~/components/SyncProgressModal', () => ({ default: class {} }));

const { default: ObservabilityService } = await import('~/services/observability.service');

type SetTextSpy = ReturnType<typeof vi.fn>;

function bed() {
	const setText: SetTextSpy = vi.fn();
	const statusBar = { setText };
	const plugin = {
		addStatusBarItem: () => statusBar,
		settings: {
			backoffRetry: { enabled: true, value: 10_000 },
			showSyncStatusInNotificationOnMobile: false,
		},
		toggleSyncUI: vi.fn(),
	};
	const service = new ObservabilityService(plugin as never);
	return { plugin, service, setText };
}

describe('ObservabilityService backoff status bar', () => {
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

	it('setBackoffStatus renders "Sync · retry in 5s" (no double "in")', () => {
		const { service, setText } = bed();
		service.setBackoffStatus(5_000);
		expect(setText).toHaveBeenLastCalledWith('Sync · retry in 5s');
	});

	it('clearBackoffStatus blanks the status bar when no last-sync history exists', () => {
		const { service, setText } = bed();
		service.setBackoffStatus(5_000);
		setText.mockClear();

		service.clearBackoffStatus();
		expect(setText).toHaveBeenCalledWith('');
	});

	it('clearBackoffStatus on a never-active timer is a no-op (no setText)', () => {
		const { service, setText } = bed();
		service.clearBackoffStatus();
		expect(setText).not.toHaveBeenCalled();
	});
});
