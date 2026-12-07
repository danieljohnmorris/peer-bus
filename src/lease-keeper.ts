import { BusError, DEFAULT_LEASE_SECONDS, type BusStore } from "./store/index.ts";

export interface TrackedLease {
	taskId: number;
	owner: { id: string; name: string };
	leaseSeconds: number;
	lastRenewedAt: number;
}

export interface LeaseKeeperOptions {
	/** Polling interval when auto-timer mode is enabled (default 10s). */
	intervalMs?: number;
	/** Floor on renewal cadence per task (default 10s; override in tests). */
	minRenewMs?: number;
	/** Whether to run an internal unref'd setInterval while tracked.size > 0 (default false). */
	autoTimer?: boolean;
	now?: () => number;
}

/**
 * Demand-driven lease auto-renewer for live MCP and omp daemon sessions.
 *
 * Keeps claimed tasks alive while the owning session is alive so long LLM turns
 * do not lose their lease mid-work. Zero DB queries when no tasks are tracked,
 * and stops immediately when the session detaches or exits so crashed sessions
 * still expire normally.
 */
export class LeaseKeeper {
	private readonly store: BusStore;
	private readonly tracked = new Map<number, TrackedLease>();
	private readonly intervalMs: number;
	private readonly minRenewMs: number;
	private readonly autoTimer: boolean;
	private readonly now: () => number;
	private timer: ReturnType<typeof setInterval> | null = null;
	private inFlight = false;

	constructor(store: BusStore, options: LeaseKeeperOptions = {}) {
		this.store = store;
		this.intervalMs = Math.max(20, options.intervalMs ?? 10_000);
		this.minRenewMs = Math.max(0, options.minRenewMs ?? 10_000);
		this.autoTimer = options.autoTimer ?? false;
		this.now = options.now ?? (() => Date.now());
	}

	get size(): number {
		return this.tracked.size;
	}

	track(taskId: number, owner: { id: string; name: string }, leaseSeconds?: number | null): void {
		const normalizedLease =
			typeof leaseSeconds === "number" && Number.isFinite(leaseSeconds) && leaseSeconds > 0
				? Math.floor(leaseSeconds)
				: DEFAULT_LEASE_SECONDS;
		this.tracked.set(taskId, {
			taskId,
			owner: { id: owner.id, name: owner.name },
			leaseSeconds: normalizedLease,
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
					if (
						!task ||
						task.claimed_by_id !== entry.owner.id ||
						(task.status !== "claimed" && task.status !== "waiting_human")
					) {
						this.tracked.delete(taskId);
						continue;
					}
					// While held for human approval, lease is paused; keep tracking so renewal
					// resumes automatically with the bumped epoch once approved.
					if (task.status === "waiting_human") continue;

					await this.store.renewTask(task.id, task.epoch, entry.owner, entry.leaseSeconds, nowMs);
					entry.lastRenewedAt = nowMs;
					renewed++;
				} catch (err) {
					if (
						err instanceof BusError &&
						(err.code === "claim_lost" || err.code === "invalid_state" || err.code === "task_not_found")
					) {
						this.tracked.delete(taskId);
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
