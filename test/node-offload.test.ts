import { afterEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatRoster } from "../src/format.ts";
import {
	computeClaimJitterMs,
	computeHeadroom,
	createNodeRuntimeState,
	initNodeSecret,
	installNodeLaunchd,
	installNodeSystemd,
	runNodeTick,
	sendNodeControl,
	type NodeHostMetrics,
} from "../src/node.ts";
import { extractOffloadResult, extractOffloadSpec } from "../src/node-spec.ts";
import { runOffload } from "../src/offload.ts";
import { createStore } from "../src/store/index.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix = "peer-bus-node-offload-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function git(args: string[], cwd: string): string {
	const res = spawnSync(
		"git",
		["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", ...args],
		{ cwd, encoding: "utf8" },
	);
	if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
	return res.stdout.trim();
}

function fakeMetrics(load1m: number, cpuCount = 8, memFreeMb = 16_000): NodeHostMetrics {
	return { cpuCount, load1m, memFreeMb, memTotalMb: 32_768, platform: process.platform, arch: process.arch };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

describe("peer-bus node daemon & compute offload (Slice 2)", () => {
	test("idle node beats busy node via headroom jitter, saturated node makes 0 claims, and roster renders node telemetry", async () => {
		const dir = makeTempDir();
		const store = createStore({ backend: "sqlite", path: join(dir, "bus.sqlite") });
		await store.migrate();
		const secret = "slice2-secret-0123456789abcdef";

		try {
			const saturated = createNodeRuntimeState(store, {
				host: "omarchy-sat",
				slotsMax: 2,
				maxLoadRatio: 0.85,
				minFreeMemMb: 1024,
				capabilities: ["node"],
				autoCaps: false,
				policy: { allowModes: ["compute"], allowCmd: [process.execPath, "node"], allowAgents: [], allowRepos: [] },
				nodeSecret: secret,
				stateDir: join(dir, "sat-state"),
				metricsProvider: () => fakeMetrics(7.6, 8, 16_000), // 0.95 load_ratio > 0.85!
				jitterScale: 0.05,
			});
			const busy = createNodeRuntimeState(store, {
				host: "omarchy-busy",
				slotsMax: 2,
				maxLoadRatio: 0.85,
				minFreeMemMb: 1024,
				capabilities: ["node"],
				autoCaps: false,
				policy: { allowModes: ["compute"], allowCmd: [process.execPath, "node"], allowAgents: [], allowRepos: [] },
				nodeSecret: secret,
				stateDir: join(dir, "busy-state"),
				metricsProvider: () => fakeMetrics(6.0, 8, 16_000), // 0.75 load_ratio -> headroom 0.25
				jitterScale: 0.1,
				rng: () => 0.5,
			});
			const idle = createNodeRuntimeState(store, {
				host: "omarchy-idle",
				slotsMax: 4,
				maxLoadRatio: 0.85,
				minFreeMemMb: 1024,
				capabilities: ["node"],
				autoCaps: false,
				policy: { allowModes: ["compute"], allowCmd: [process.execPath, "node"], allowAgents: [], allowRepos: [] },
				nodeSecret: secret,
				stateDir: join(dir, "idle-state"),
				metricsProvider: () => fakeMetrics(0.4, 8, 28_000), // 0.05 load_ratio -> headroom 0.95
				jitterScale: 0.1,
				rng: () => 0.5,
			});

			// Verify headroom math
			expect(computeClaimJitterMs(computeHeadroom({
				schema: "node/v1",
				slots_max: 4,
				slots_busy: 0,
				active_task_ids: [],
				cpu_count: 8,
				load_1m: 0.4,
				load_ratio: 0.05,
				mem_free_mb: 28_000,
				mem_total_mb: 32_768,
				platform: process.platform,
				arch: process.arch,
				allow_modes: ["compute"],
				allow_agents: [],
				allow_repos: [],
				max_load_ratio: 0.85,
				min_free_mem_mb: 1024,
				draining: false,
				auth_mode: "hmac",
			}), () => 0)).toBeLessThan(200);

			// Enqueue an async offload task
			const me = { id: "cli:hades:1", name: "cli@hades", host: "hades", agent: "cli" };
			const submitted = await runOffload(store, {
				me,
				cwd: dir,
				mode: "compute",
				argv: [process.execPath, "-e", "console.log('WIN_FROM_NODE')"],
				syncMode: "none",
				async: true,
				nodeSecret: secret,
			});

			// Saturated node must claim 0 tasks
			expect(await runNodeTick(store, saturated)).toBe(0);

			// Race busy vs idle concurrently — idle node has much smaller jitter and wins!
			const [busyClaims, idleClaims] = await Promise.all([
				runNodeTick(store, busy),
				runNodeTick(store, idle),
			]);
			expect(idleClaims).toBe(1);
			expect(busyClaims).toBe(0);

			await Promise.all([...idle.activeJobs.values()].map((j) => j.done));

			const doneTask = await store.getTask(submitted.taskId);
			expect(doneTask?.status).toBe("completed");
			const res = extractOffloadResult(doneTask!);
			expect(res?.host).toBe("omarchy-idle");
			expect(res?.exit_code).toBe(0);
			expect(res?.stdout_tail).toContain("WIN_FROM_NODE");

			// Roster formatting renders live node telemetry cleanly
			await runNodeTick(store, idle);
			const roster = formatRoster(await store.listSessions(20));
			expect(roster).toContain("slots:0/4");
			expect(roster).toContain("load:0.05");
			expect(roster).toContain("ram:27/32G");

			// Drain & resume control via sendNodeControl
			await sendNodeControl(store, me, "omarchy-idle", "drain");
			await runNodeTick(store, idle);
			expect(idle.draining).toBe(true);
			await runNodeTick(store, idle);
			expect(formatRoster(await store.listSessions(20))).toContain("draining");

			await sendNodeControl(store, me, "omarchy-idle", "resume");
			await runNodeTick(store, idle);
			expect(idle.draining).toBe(false);
		} finally {
			await store.close();
		}
	});

	test("end-to-end dirty git compute offload redacts secrets, wakes requester, and tears down worktree", async () => {
		const dir = makeTempDir();
		const originBare = join(dir, "origin.git");
		const devRepo = join(dir, "dev-repo");
		const store = createStore({ backend: "sqlite", path: join(dir, "bus.sqlite") });
		await store.migrate();
		const secret = "slice2-git-secret-abcdef0123456789";

		mkdirSync(originBare, { recursive: true });
		git(["init", "--bare", "-b", "main"], originBare);
		git(["clone", originBare, devRepo], dir);
		git(["config", "user.email", "test@example.com"], devRepo);
		git(["config", "user.name", "Test User"], devRepo);
		writeFileSync(join(devRepo, "base.txt"), "base\n");
		git(["add", "."], devRepo);
		git(["commit", "-m", "init"], devRepo);
		git(["push", "-u", "origin", "main"], devRepo);

		// Unpushed commit + dirty edit + new untracked test script that prints a synthetic token
		writeFileSync(join(devRepo, "unpushed.txt"), "from-unpushed-commit\n");
		git(["add", "unpushed.txt"], devRepo);
		git(["commit", "-m", "unpushed"], devRepo);
		writeFileSync(join(devRepo, "base.txt"), "base-modified\n");
		writeFileSync(
			join(devRepo, "verify.mjs"),
			[
				'import { readFileSync } from "node:fs";',
				'console.log("UNPUSHED=" + readFileSync("unpushed.txt", "utf8").trim());',
				'console.log("DIRTY=" + readFileSync("base.txt", "utf8").trim());',
				'console.log("LEAK=" + "sk-ant-" + "api03-abcdefghijklmnopqrstuvwxyz");',
			].join("\n"),
		);

		try {
			const requester = { id: "agy:req-1234", name: "app@hades#req1", host: "hades", agent: "agy" };
			await store.heartbeat(requester, { status: "idle" });
			await store.initCursor("agy", requester.id);

			const nodeState = createNodeRuntimeState(store, {
				host: "omarchy-2",
				slotsMax: 2,
				maxLoadRatio: 0.9,
				minFreeMemMb: 64,
				capabilities: ["node", "linux-test"],
				autoCaps: false,
				policy: {
					allowModes: ["compute"],
					allowCmd: [process.execPath, "node"],
					allowAgents: [],
					allowRepos: ["danieljohnmorris/*"],
				},
				nodeSecret: secret,
				stateDir: join(dir, "node-state"),
				metricsProvider: () => fakeMetrics(0.1, 8, 16_000),
				jitterScale: 0,
			});

			let capturedOut = "";
			const offloadPromise = runOffload(store, {
				me: requester,
				cwd: devRepo,
				mode: "compute",
				argv: [process.execPath, "verify.mjs"],
				syncMode: "git-bundle",
				repoOverride: "danieljohnmorris/demo",
				cloneUrlOverride: originBare,
				requireCaps: ["linux-test"],
				replyToSession: requester.id,
				fallbackLocal: false,
				nodeSecret: secret,
				pollMs: 50,
				onStdout: (s) => {
					capturedOut += s;
				},
			});

			// Drive node ticks until task completes
			for (let i = 0; i < 40; i++) {
				await runNodeTick(store, nodeState);
				if (nodeState.activeJobs.size > 0) {
					await Promise.all([...nodeState.activeJobs.values()].map((j) => j.done));
					break;
				}
				await new Promise((r) => setTimeout(r, 40));
			}

			const outcome = await offloadPromise;
			expect(outcome.exitCode).toBe(0);
			expect(outcome.fallbackLocal).toBe(false);
			expect(capturedOut).toContain("UNPUSHED=from-unpushed-commit");
			expect(capturedOut).toContain("DIRTY=base-modified");
			expect(capturedOut).toContain("LEAK=[REDACTED:anthropic_api_key]");
			expect(capturedOut).not.toContain("api03-abcdefghijklmnopqrstuvwxyz");
			expect(outcome.result?.secrets_redacted_count).toBeGreaterThanOrEqual(1);

			// Requester was woken via peer-bus message
			const inbox = await store.poll("agy", requester.id, 10);
			expect(inbox.some((m) => m.text.includes(`task #${outcome.taskId}`) && m.text.includes("completed"))).toBe(true);

			// Ephemeral worktree was torn down cleanly
			expect(existsSync(join(dir, "node-state", "node-work", `task-${outcome.taskId}-e1`))).toBe(false);
		} finally {
			await store.close();
		}
	});

	test("cancelTask kills active child PGID cleanly, crash lease expiry reclaims on node 2, and --fallback-local is race-free", async () => {
		const dir = makeTempDir();
		const store = createStore({ backend: "sqlite", path: join(dir, "bus.sqlite") });
		await store.migrate();
		const secret = "slice2-cancel-secret-0123456789";

		try {
			const me = { id: "cli:hades:2", name: "cli@hades", host: "hades", agent: "cli" };

			// 1. Race-free --fallback-local when 0 nodes are online
			let localOut = "";
			const fallbackRes = await runOffload(store, {
				me,
				cwd: dir,
				mode: "compute",
				argv: [process.execPath, "-e", "console.log('LOCAL_FALLBACK_OK')"],
				syncMode: "none",
				queueTimeoutMs: 100,
				fallbackLocal: true,
				nodeSecret: secret,
				pollMs: 30,
				onStdout: (s) => {
					localOut += s;
				},
			});
			expect(fallbackRes.fallbackLocal).toBe(true);
			expect(fallbackRes.exitCode).toBe(0);
			expect(localOut).toContain("LOCAL_FALLBACK_OK");
			expect((await store.getTask(fallbackRes.taskId))?.status).toBe("cancelled");

			// 2. Remote cancellation via cancelTask -> LeaseKeeper onClaimLost kills long-running child PGID!
			const node1 = createNodeRuntimeState(store, {
				host: "omarchy-kill",
				slotsMax: 2,
				maxLoadRatio: 0.9,
				minFreeMemMb: 64,
				capabilities: ["node"],
				autoCaps: false,
				policy: { allowModes: ["compute"], allowCmd: [process.execPath, "node"], allowAgents: [], allowRepos: [] },
				nodeSecret: secret,
				leaseSeconds: 30,
				stateDir: join(dir, "kill-state"),
				metricsProvider: () => fakeMetrics(0.1, 8, 16_000),
				jitterScale: 0,
			});

			const longTask = await runOffload(store, {
				me,
				cwd: dir,
				mode: "compute",
				argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
				syncMode: "none",
				async: true,
				nodeSecret: secret,
			});
			expect(await runNodeTick(store, node1)).toBe(1);
			const activeJob = node1.activeJobs.get(longTask.taskId);
			expect(activeJob).toBeDefined();

			// External cancel -> next LeaseKeeper tick fires onClaimLost -> kills child PGID!
			await store.cancelTask(longTask.taskId, me);
			await node1.leaseKeeper.tick(Date.now() + 20_000);
			await activeJob!.done;
			expect(node1.activeJobs.size).toBe(0);
			expect(node1.busySlots.size).toBe(0);

			// 3. Crash recovery: dead worker's lease expires -> second healthy node reclaims with epoch 2 & completes!
			const crashTask = await runOffload(store, {
				me,
				cwd: dir,
				mode: "compute",
				argv: [process.execPath, "-e", "console.log('RECLAIMED_OK')"],
				syncMode: "none",
				async: true,
				nodeSecret: secret,
			});
			const deadNode = { id: "node:dead:1", name: "node@dead#1" };
			const deadClaim = await store.claimTask(deadNode, { id: crashTask.taskId, leaseSeconds: 30 });
			expect(deadClaim?.epoch).toBe(1);

			// Advance time past lease expiry and tick healthy node2
			const futureMs = Date.now() + 120_000;
			// Refresh spec expires_at check works because default TTL is +1h (> +2m)
			const node2 = createNodeRuntimeState(store, {
				host: "omarchy-rescue",
				slotsMax: 2,
				maxLoadRatio: 0.9,
				minFreeMemMb: 64,
				capabilities: ["node"],
				autoCaps: false,
				policy: { allowModes: ["compute"], allowCmd: [process.execPath, "node"], allowAgents: [], allowRepos: [] },
				nodeSecret: secret,
				stateDir: join(dir, "rescue-state"),
				metricsProvider: () => fakeMetrics(0.1, 8, 16_000),
				jitterScale: 0,
			});
			// Make task ready at futureMs by releasing or claiming directly at futureMs via runNodeTick
			const spec = extractOffloadSpec((await store.getTask(crashTask.taskId))!);
			expect(spec).not.toBeNull();
			// Simulate expired lease in DB by forcing claimTask with expired timestamp
			const reclaimed = await store.claimTask(node2.identity, { id: crashTask.taskId, leaseSeconds: 60, nowMs: futureMs });
			expect(reclaimed?.epoch).toBe(2);
			// Release so node2's runNodeTick picks it up cleanly at epoch 3
			await store.releaseTask(crashTask.taskId, reclaimed!.epoch, node2.identity, futureMs);
			expect(await runNodeTick(store, node2)).toBe(1);
			await Promise.all([...node2.activeJobs.values()].map((j) => j.done));
			const rescued = await store.getTask(crashTask.taskId);
			expect(rescued?.status).toBe("completed");
			expect(rescued?.epoch).toBe(3);
			expect(extractOffloadResult(rescued!)?.stdout_tail).toContain("RECLAIMED_OK");
		} finally {
			await store.close();
		}
	});

	test("initNodeSecret, installNodeSystemd, and installNodeLaunchd write clean configs in temp HOME", () => {
		const homeDir = makeTempDir("peer-bus-node-install-");
		const envFile = join(homeDir, ".config", "peer-bus", "postgres.env");

		// Dry-run does not create file
		const dry = initNodeSecret({ envFile, homeDir, dryRun: true });
		expect(dry.created).toBe(true);
		expect(existsSync(envFile)).toBe(false);

		// Real write creates secret and preserves existing lines idempotently
		mkdirSync(join(homeDir, ".config", "peer-bus"), { recursive: true });
		writeFileSync(envFile, "PEER_BUS_URL=postgres://mock/bus\n", { mode: 0o600 });
		const written = initNodeSecret({ envFile, homeDir });
		expect(written.created).toBe(true);
		const content = readFileSync(envFile, "utf8");
		expect(content).toContain("PEER_BUS_URL=postgres://mock/bus");
		expect(content).toMatch(/PEER_BUS_NODE_SECRET=[0-9a-f]{64}/);
		expect(initNodeSecret({ envFile, homeDir }).created).toBe(false);

		// Systemd unit
		const sd = installNodeSystemd({
			execPath: "/usr/bin/bun",
			busEntry: "/opt/peer-bus/dist/bus.js",
			nodeArgs: ["--slots", "4", "--allow-cmd", "cargo,bun"],
			homeDir,
		});
		expect(sd.written).toBe(true);
		expect(existsSync(sd.path)).toBe(true);
		expect(sd.content).toContain("KillMode=control-group");
		expect(sd.content).toContain("EnvironmentFile=-%h/.config/peer-bus/postgres.env");
		expect(sd.content).toContain("--slots 4 --allow-cmd cargo,bun");

		// Launchd plist
		const ld = installNodeLaunchd({
			execPath: "/usr/bin/bun",
			busEntry: "/opt/peer-bus/dist/bus.js",
			nodeArgs: ["--slots", "2"],
			homeDir,
		});
		expect(ld.written).toBe(true);
		expect(existsSync(ld.path)).toBe(true);
		expect(ld.content).toContain("<string>io.peer-bus.node</string>");
		expect(ld.content).toContain("<string>node</string>");
	});
});
