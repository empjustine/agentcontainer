/**
 * @fileoverview build.mjs — build the otel-flightrecorder binary for this host
 * (docs/d083/d113: every unit owns its build entry). The Go binary is static
 * (CGO_ENABLED=0) so it fits the service/container targets the recorder wraps.
 *
 * Usage: ../node-run.sh otel-flightrecorder/build.mjs
 */
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const unitRoot = dirname(fileURLToPath(import.meta.url));

function goBinary() {
	const probe = spawnSync("go", ["version"], { stdio: "ignore" });
	if (probe.status === 0) {
		return "go";
	}
	const shims = `${process.env.HOME ?? ""}/.local/share/mise/shims/go`;
	const viaShim = spawnSync(shims, ["version"], { stdio: "ignore" });
	if (viaShim.status === 0) {
		return shims;
	}
	throw new Error(
		"go toolchain not found; run ../dev-tools.sh go or install it",
	);
}

const go = goBinary();
const result = spawnSync(
	go,
	["build", "-trimpath", "-ldflags=-s -w", "-o", "otel-flightrecorder", "."],
	{
		cwd: unitRoot,
		stdio: "inherit",
		env: { ...process.env, CGO_ENABLED: "0" },
	},
);
process.exit(result.status ?? 1);
