import { BusError, DEFAULT_LEASE_SECONDS, type BusStore } from "./store/index.ts";

export type LeaseLossReason = "claim_lost" | "cancelled" | "owner_changed" | "not_found" | "invalid_state";

export interface TrackedLease {
	taskId: number;
	owner: { id: string; name: string };
	leaseSeconds: number;
	expectedEpoch?: number;
	lastRenewedAt: number;
}

export interface LeaseKeeperOptions {
	/** Polling interval when auto-timer mode is enabled (default 10s). */
	intervalMs?: number;
	/** Floor on renewal cadence per task (default 10s; override in tests). */
	minRenewMs?: number;
	/** Whether to run an internal unref'd setInterval while tracked.size > 0 (default false). */
	autoTimer?: boolean;
	/** Optional callback invoked immediately when a tracked lease is lost or cancelled. */
	onClaimLost?: (taskId: number, reason: LeaseLossReason) => void;
	now?: () => number;
}

/**
 * Demand-driven lease auto-renewer for live MCP, omp daemon, and peer-bus node sessions.
 *
 * Keeps claimed tasks alive while the owning session is alive so long LLM turns
 * or offloaded jobs do not lose their lease mid-work. Zero DB queries when no tasks
 * are tracked, and stops immediately when the session detaches or exits so crashed
 * sessions still expire normally.
 */
export class LeaseKeeper {
	private readonly store: BusStore;
	private readonly tracked = new Map<number, TrackedLease>();
	private readonly intervalMs: number;
	private readonly minRenewMs: number;
	private readonly autoTimer: boolean;
	private readonly onClaimLost?: (taskId: number, reason: LeaseLossReason) => void;
	private readonly now: () => number;
	private timer: ReturnType<typeof setInterval> | null = null;
	private inFlight = false;

	constructor(store: BusStore, options: LeaseKeeperOptions = {}) {
		this.store = store;
		this.intervalMs = Math.max(20, options.intervalMs ?? 10_000);
		this.minRenewMs = Math.max(0, options.minRenewMs ?? 10_000);
		this.autoTimer = options.autoTimer ?? false;
		this.onClaimLost = options.onClaimLost;
		this.now = options.now ?? (() => Date.now());
	}

	get size(): number {
		return this.tracked.size;
	}

	track(
		taskId: number,
		owner: { id: string; name: string },
		leaseSeconds?: number | null,
		expectedEpoch?: number,
	): void {
		const normalizedLease =
			typeof leaseSeconds === "number" && Number.isFinite(leaseSeconds) && leaseSeconds > 0
				? Math.floor(leaseSeconds)
				: DEFAULT_LEASE_SECONDS;
		this.tracked.set(taskId, {
			taskId,
			owner: { id: owner.id, name: owner.name },
			leaseSeconds: normalizedLease,
			...(typeof expectedEpoch === "number" && Number.isInteger(expectedEpoch) ? { expectedEpoch } : {}),
			lastRenewedAt: this.now(),
		});
		this.syncTimer();
	}

	untrack(taskId: number): void {
		this.tracked.delete(taskId);
		this.syncTimer();
	}

	untrackOwner(ownerId: string): void {
		for (const [taskId, entry] of this.tracked) {
			if (entry.owner.id === ownerId) this.tracked.delete(taskId);
		}
		this.syncTimer();
	}

	stop(): void {
		this.tracked.clear();
		if (this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	private notifyLost(taskId: number, reason: LeaseLossReason): void {
		this.tracked.delete(taskId);
		if (this.onClaimLost) {
			try {
				this.onClaimLost(taskId, reason);
			} catch {
				// listener errors must not crash renewal loop
			}
		}
	}

	private syncTimer(): void {
		if (!this.autoTimer) return;
		if (this.tracked.size > 0 && !this.timer) {
			this.timer = setInterval(() => {
				void this.tick().catch(() => {});
			}, this.intervalMs);
			this.timer.unref?.();
		} else if (this.tracked.size === 0 && this.timer) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	async tick(nowMs = this.now()): Promise<number> {
		if (this.tracked.size === 0 || this.inFlight) return 0;
		this.inFlight = true;
		let renewed = 0;
		try {
			for (const [taskId, entry] of [...this.tracked.entries()]) {
				const renewEveryMs = Math.max(this.minRenewMs, Math.floor((entry.leaseSeconds * 1000) / 3));
				if (nowMs - entry.lastRenewedAt < renewEveryMs) continue;

				try {
					const task = await this.store.getTask(taskId);
					if (!task) {
						this.notifyLost(taskId, "not_found");
						continue;
					}
					if (task.status === "cancelled") {
						this.notifyLost(taskId, "cancelled");
						continue;
					}
					if (task.claimed_by_id !== entry.owner.id) {
						this.notifyLost(taskId, "owner_changed");
						continue;
					}
					if (task.status !== "claimed" && task.status !== "waiting_human") {
						this.notifyLost(taskId, "invalid_state");
						continue;
					}
					if (entry.expectedEpoch !== undefined && task.epoch !== entry.expectedEpoch) {
						this.notifyLost(taskId, "claim_lost");
						continue;
					}
					// While held for human approval, lease is paused; keep tracking so renewal
					// resumes automatically with the bumped epoch once approved.
					if (task.status === "waiting_human") continue;

					await this.store.renewTask(task.id, task.epoch, entry.owner, entry.leaseSeconds, nowMs);
					entry.lastRenewedAt = nowMs;
					renewed++;
				} catch (err) {
					if (err instanceof BusError) {
						if (err.code === "claim_lost") this.notifyLost(taskId, "claim_lost");
						else if (err.code === "invalid_state") this.notifyLost(taskId, "invalid_state");
						else if (err.code === "task_not_found") this.notifyLost(taskId, "not_found");
					}
					// Transient storage errors are retried on the next tick.
				}
			}
		} finally {
			this.inFlight = false;
			this.syncTimer();
		}
		return renewed;
	}
}
