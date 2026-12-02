#!/usr/bin/env bun
/**
 * Build standalone ESM bundles in `dist/` that run cleanly under both
 * Node 22.13+ and Bun with zero runtime dependencies.
 */
import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const DIST = join(ROOT, "dist");

rmSync(DIST, { recursive: true, force: true });
mkdirSync(DIST, { recursive: true });

const targets = [
	{ entry: join(ROOT, "bin/bus.ts"), out: join(DIST, "bus.js") },
	{ entry: join(ROOT, "bin/mcp.ts"), out: join(DIST, "mcp.js") },
	{ entry: join(ROOT, "src/daemon.ts"), out: join(DIST, "daemon.js") },
];

for (const { entry, out } of targets) {
	const result = await Bun.build({
		entrypoints: [entry],
		target: "node",
		format: "esm",
		external: ["bun:sqlite", "node:sqlite"],
		minify: false,
	});
	if (!result.success) {
		for (const log of result.logs) console.error(log);
		process.exit(1);
	}
	let code = await result.outputs[0]!.text();
	// Strip any bun shebang / `// @bun` pragma (the latter causes Bun to skip UTF-8 decoding)
	// and prepend a Node-compatible shebang (Bun runs it cleanly too).
	code = code.replace(/^#!.*\n/, "").replace(/^\/\/ @bun\n+/, "");
	code = `#!/usr/bin/env node\n${code}`;
	writeFileSync(out, code, "utf8");
	chmodSync(out, 0o755);
}

// Sanity check that expected artifacts exist and are non-empty.
for (const { out } of targets) {
	const size = readFileSync(out).length;
	console.log(`built ${out.replace(`${ROOT}/`, "")} (${(size / 1024).toFixed(1)} KB)`);
}
