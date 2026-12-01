/**
 * @fileoverview search-references.mjs — cross-repo / cross-branch search over
 * the bare reference farm, the layer `non-bare-issues.md` deferred as
 * "Serving (future)". Design and rationale: docs/d043.
 *
 * Three subcommands, one engine (Zoekt in the official container image):
 *
 *   index  — discover bare mirrors (lib/git-core.mjs), run one `zoekt-git-index`
 *            container per mirror, --jobs wide, into an index dir that is a
 *            SIBLING of the farm (never inside it: a shard written under a
 *            mirror's working tree is exactly the layout the mirror work
 *            deleted — see non-bare-issues.md).
 *   serve  — run `zoekt-webserver` over that index dir on a host port. The
 *            coding-agent runner already uses `workload_network host`, so the
 *            container reaches this without any bind mount and therefore
 *            without podman's `z,U` relabel walk (the whole point of d043).
 *   query  — POST `<server>/api/search` when a server is up, else one-shot the
 *            `zoekt` CLI container. JSON or `repo:path:line:` text out.
 *
 * Why one container invocation PER mirror and not one for the whole farm:
 * zoekt-git-index sets `opts.RepositoryDescription.Name` from the first repo
 * when it is empty and never resets it, so a multi-repo invocation indexes
 * every repo under the first repo's name (verified against upstream source).
 * The container start cost is noise next to indexing a real repo.
 *
 * Why the container image and not a host `go install`: Zoekt ships no prebuilt
 * release binaries, and the repo already requires a container tool for every
 * other runtime (build.mjs). The image is multi-arch amd64+arm64. See d043.
 *
 * Env:
 *   REFERENCES_ROOT     farm root (default ~/Downloads/references)
 *   REFERENCES_INDEX    index dir (default ~/Downloads/references-index)
 *   ZOEKT_IMAGE         engine image (default ghcr.io/sourcegraph/zoekt:latest)
 *   CONTAINER_TOOL      podman|docker override (else PATH probe)
 */

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";

import { parseFlags, runEntry } from "./lib/cli.mjs";
import {
	DEFAULT_MAX_DEPTH,
	DEFAULT_ROOT,
	filterByGlobs,
	findBareMirrors,
	logError,
	logInfo,
	logWarn,
	pool,
	requireReadableRoot,
	setLogTool,
} from "./lib/git-core.mjs";

setLogTool("git/search-references");

/**
 * docs/d060's "Run inputs still read from the environment" schedules the three
 * run inputs among the ambient reads below — `ZOEKT_IMAGE`, `ZOEKT_SERVER` and
 * `ZOEKT_PORT`, which choose what a run queries — for a flag at the next edit.
 * `REFERENCES_INDEX` (an index path) and `CONTAINER_TOOL` (this host's engine)
 * are host state and stay in the environment.
 */

/**
 * Where index shards live when `--index` is not given. A sibling of the farm,
 * for the same reason `DEFAULT_DEST` is: never write into a tree the farm
 * walk or a future `--delete-originals` touches.
 */
const DEFAULT_INDEX =
	process.env.REFERENCES_INDEX ??
	join(homedir(), "Downloads", "references-index");

/** Multi-arch OCI image carrying zoekt-git-index / zoekt-webserver / zoekt. */
const DEFAULT_IMAGE =
	process.env.ZOEKT_IMAGE ?? "ghcr.io/sourcegraph/zoekt:latest";

/** Where the farm and the index are mounted inside the engine container. */
const FARM_MOUNT = "/refs";
const INDEX_MOUNT = "/data/index";

/** @returns {string|null} the container runtime, or null when none is present. */
function containerTool() {
	if (process.env.CONTAINER_TOOL) {
		return process.env.CONTAINER_TOOL;
	}
	for (const tool of ["podman", "docker"]) {
		if (spawnSync(tool, ["--version"], { stdio: "ignore" }).status === 0) {
			return tool;
		}
	}
	return null;
}

/**
 * Run a command to completion, streaming stdout/stderr through. Returns the
 * exit code (engine failures are reported per repo by the caller, not thrown).
 * @param {string} cmd
 * @param {string[]} args
 * @returns {Promise<number>}
 */
function run(cmd, args) {
	return new Promise((resolve) => {
		const child = spawn(cmd, args, { stdio: "inherit" });
		child.on("close", (code) => resolve(code ?? 1));
		child.on("error", (err) => {
			logError("spawn failed", { cmd, error: err.message });
			resolve(127);
		});
	});
}

/**
 * Container argv common to every subcommand: the farm read-only at /refs, the
 * index read-write at /data/index, engine image last.
 * @param {string} tool
 * @param {string} root
 * @param {string} index
 * @returns {string[]}
 */
function containerBase(tool, root, index) {
	return [
		tool,
		"run",
		"--rm",
		"-v",
		`${root}:${FARM_MOUNT}:ro`,
		"-v",
		`${index}:${INDEX_MOUNT}`,
		DEFAULT_IMAGE,
	];
}

/**
 * Translate a host mirror path into its `/refs/...` path inside the engine
 * container.
 * @param {string} root
 * @param {string} repo
 * @returns {string}
 */
function containerRepoPath(root, repo) {
	return `${FARM_MOUNT}/${relative(root, repo)}`;
}

/**
 * @typedef {object} IndexOptions
 * @property {string} root
 * @property {string} index
 * @property {number} jobs
 * @property {number} maxDepth
 * @property {string} branches
 * @property {string[]} only
 * @property {string[]} exclude
 * @property {boolean} all
 */

/**
 * Index one mirror. `-repo_cache` is what makes Zoekt name the repo by its path
 * under the farm (`github.com/owner/repo`) instead of by basename, so the
 * `repo:` filter is the path a human already knows.
 * @param {string} repo
 * @param {IndexOptions} o
 * @param {string} tool
 * @returns {Promise<boolean>}
 */
async function indexOne(repo, o, tool) {
	const argv = containerBase(tool, o.root, o.index).concat([
		"zoekt-git-index",
		"-index",
		INDEX_MOUNT,
		"-repo_cache",
		FARM_MOUNT,
		// Mirrors have no submodule object stores (non-bare-issues.md); recursing
		// would only emit a warning per repo.
		"-submodules=false",
		"-branches",
		o.branches,
		containerRepoPath(o.root, repo),
	]);
	// containerBase always opens with the container binary; the guard is the
	// type gate's form of that fact.
	const [cmd] = argv;
	if (cmd === undefined) {
		throw new Error("container command missing");
	}
	const code = await run(cmd, argv.slice(1));
	if (code !== 0) {
		logWarn("index failed — shard left as-is", { repo, code });
		return false;
	}
	logInfo("indexed", { repo, branches: o.branches });
	return true;
}

/**
 * @param {string[]} argv
 * @returns {IndexOptions}
 */
function parseIndexArgs(argv) {
	const { values: v } = parseFlags(argv, {
		root: { default: DEFAULT_ROOT },
		index: { default: DEFAULT_INDEX },
		jobs: { kind: "number", default: 4 },
		"max-depth": { kind: "number", default: DEFAULT_MAX_DEPTH },
		branches: { default: "HEAD" },
		only: { kind: "list" },
		exclude: { kind: "list" },
		all: { kind: "bool" },
	});
	/** @type {IndexOptions} */
	return {
		root: v.root,
		index: v.index,
		jobs: v.jobs,
		maxDepth: v["max-depth"],
		branches: v.branches,
		only: v.only,
		exclude: v.exclude,
		all: v.all,
	};
}

/**
 * @param {string[]} argv
 * @returns {Promise<void>}
 */
async function cmdIndex(argv) {
	const o = parseIndexArgs(argv);
	requireReadableRoot(o.root, "reference root not found");
	// Indexing is OPT-IN, one interesting repo at a time (docs/d043). A blanket
	// farm index multiplies the whole 73 GB by every branch and is almost never
	// what is wanted — the farm is a long tail and only a few repos are ever
	// searched deeply. `--all` is the explicit escape hatch, never the default.
	if (o.only.length === 0 && !o.all) {
		logWarn(
			"nothing selected — indexing is opt-in; pass --only GLOB (or --all for the whole farm)",
			{ root: o.root },
		);
		return;
	}
	const tool = containerTool();
	if (!tool) {
		throw new Error("no podman or docker on PATH — the engine runs as a container (docs/d043)");
	}
	const engine = tool;

	const discovered = findBareMirrors(o.root, o.maxDepth);
	const rels = discovered.map((p) => relative(o.root, p));
	const kept = new Set(filterByGlobs(rels, o.only, o.exclude));
	const repos = discovered.filter((p) => kept.has(relative(o.root, p)));

	logInfo("discovered bare mirrors", {
		root: o.root,
		count: repos.length,
		skippedByFilter: discovered.length - repos.length,
		jobs: o.jobs,
		branches: o.branches,
		index: o.index,
		all: o.all ? 1 : 0,
	});
	if (repos.length === 0) {
		logWarn("no bare mirrors found — run ./git/migrate.sh first", {
			root: o.root,
		});
		return;
	}

	mkdirSync(o.index, { recursive: true });

	const results = await pool(repos, o.jobs, (repo) =>
		indexOne(repo, o, engine),
	);
	const failed = results.filter((ok) => !ok).length;
	logInfo("index summary", {
		mirrors: repos.length,
		ok: repos.length - failed,
		failed,
	});
	if (failed) {
		process.exitCode = 1;
	}
}

/**
 * @param {string[]} argv
 * @returns {{ root: string, index: string, port: number }}
 */
function parseServeArgs(argv) {
	const { values: v } = parseFlags(argv, {
		root: { default: DEFAULT_ROOT },
		index: { default: DEFAULT_INDEX },
		port: { kind: "number", default: 6070 },
	});
	return { root: v.root, index: v.index, port: v.port };
}

/**
 * @param {string[]} argv
 * @returns {Promise<void>}
 */
async function cmdServe(argv) {
	const o = parseServeArgs(argv);
	if (!existsSync(o.index)) {
		throw Object.assign(new Error("index dir not found (run index first)"), {
			index: o.index,
		});
	}
	const tool = containerTool();
	if (!tool) {
		throw new Error("no podman or docker on PATH (docs/d043)");
	}
	const engine = tool;
	// `-p 6070:6070` on the host network namespace is what lets the agent
	// container (workload_network host) reach the server WITHOUT mounting the
	// farm — the mount-free property is the reason this layer exists.
	const argvOri = containerBase(engine, o.root, o.index).concat([
		"-p",
		`${o.port}:${o.port}`,
		"zoekt-webserver",
		"-index",
		INDEX_MOUNT,
		"-listen",
		`:${o.port}`,
	]);
	logInfo("serving reference search", {
		port: o.port,
		index: o.index,
		image: DEFAULT_IMAGE,
	});
	// exec-style: the container IS the server process; forwarding signal/exit
	// keeps `./git/search-references.sh serve` a normal long-running command.
	const [cmdOri] = argvOri;
	if (cmdOri === undefined) {
		throw new Error("container command missing");
	}
	const code = await run(cmdOri, argvOri.slice(1));
	process.exitCode = code;
}

/**
 * @param {string[]} argv
 * @returns {{ root: string, index: string, query: string,
 *   server: string, port: number, num: number, json: boolean, list: boolean }}
 */
function parseQueryArgs(argv) {
	const { values: v, positionals } = parseFlags(
		argv,
		{
			root: { default: DEFAULT_ROOT },
			index: { default: DEFAULT_INDEX },
			server: { default: process.env.ZOEKT_SERVER ?? "" },
			port: {
				kind: "number",
				default: Number(process.env.ZOEKT_PORT ?? 6070),
			},
			num: { kind: "number", default: 50 },
			json: { kind: "bool" },
			list: { kind: "bool" },
		},
		// The query is every non-flag token, in the shell's own order: an
		// unquoted multi-word query still searches for all of it as one query.
		"join",
	);
	return {
		root: v.root,
		index: v.index,
		query: positionals.join(" "),
		server: v.server,
		port: v.port,
		num: v.num,
		json: v.json,
		list: v.list,
	};
}

/**
 * Query a running webserver's JSON API. The server returns Zoekt's standard
 * `{Result:{Files:[{Repository,Branches,FileName,Matches:[{LineNumber,
 * LineMatches:[{Line}]}]}]}}` shape; the agent-facing projection keeps repo,
 * branch, path and the matched line.
 * @param {{ server: string, query: string, num: number }} o
 * @returns {Promise<object>}
 */
async function queryServer(o) {
	const base = /^https?:\/\//.test(o.server) ? o.server : `http://${o.server}`;
	const url = `${base.replace(/\/$/, "")}/api/search?q=${encodeURIComponent(
		o.query,
	)}&num=${o.num}`;
	const res = await fetch(url);
	if (!res.ok) {
		throw Object.assign(new Error("search server answered non-2xx"), {
			status: res.status,
			statusText: res.statusText,
		});
	}
	return /** @type {Promise<object>} */ (res.json());
}

/**
 * One-shot container query for when no server is running: `zoekt` reads the
 * index dir directly. `-jsonl` is the machine format; `-l` lists files only.
 * @param {string} tool
 * @param {{ root: string, index: string, query: string, num: number,
 *   json: boolean, list: boolean }} o
 * @returns {Promise<number>}
 */
async function queryOneShot(tool, o) {
	const argv = containerBase(tool, o.root, o.index).concat([
		"zoekt",
		"-index_dir",
		INDEX_MOUNT,
		...(o.list ? ["-l"] : []),
		...(o.json ? ["-jsonl"] : []),
		o.query,
	]);
	// containerBase always opens with the container binary; the guard is the
	// type gate's form of that fact.
	const [cmd] = argv;
	if (cmd === undefined) {
		throw new Error("container command missing");
	}
	return run(cmd, argv.slice(1));
}

/**
 * @param {string[]} argv
 * @returns {Promise<void>}
 */
async function cmdQuery(argv) {
	const o = parseQueryArgs(argv);
	if (!o.query) {
		throw new Error("empty query");
	}

	if (o.server) {
		// A configured-but-unreachable server should not be fatal when the index
		// is on this host: degrade to the one-shot path rather than fail the query.
		try {
			const data = await queryServer(o);
			if (o.json) {
				process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
				return;
			}
			const files = /** @type {any[]} */ (
				/** @type {any} */ (data).Result?.Files ?? []
			);
			for (const f of files) {
				for (const m of f.Matches ?? []) {
					for (const lm of m.LineMatches ?? []) {
						process.stdout.write(
							`${f.Repository}:${f.FileName}:${m.LineNumber}:${(lm.Line ?? "").trimEnd()}\n`,
						);
					}
				}
			}
			return;
		} catch (err) {
			logWarn("search server unreachable — falling back to one-shot", {
				server: o.server,
				error: err,
			});
		}
	}

	// Only the one-shot path needs the engine; a reachable server is queried
	// with plain fetch and never needs a container tool on this host.
	const tool = containerTool();
	if (!tool) {
		throw new Error("no podman or docker on PATH (docs/d043)");
	}
	process.exitCode = await queryOneShot(tool, o);
}

const USAGE =
	"usage: ./node-run.sh git/search-references.mjs <index|serve|query> [flags]\n\n" +
	"  index [--only GLOB]... [--all] [--root DIR] [--index DIR] [--jobs N]\n" +
	"        [--max-depth N] [--branches REFS] [--exclude GLOB]\n" +
	"        (indexing is opt-in: --only selects repos; --all is the explicit farm-wide build)\n" +
	"  serve [--root DIR] [--index DIR] [--port N]\n" +
	"  query 'PATTERN [repo:...] [branch:...]' [--server URL] [--num N]\n" +
	"        [--json] [--list] [--root DIR] [--index DIR]\n";

/** @param {string[]} argv */
function asksForHelp(argv) {
	return argv.includes("-h") || argv.includes("--help");
}

/**
 * @param {string[]} argv
 * @returns {Promise<void>}
 */
async function main(argv) {
	const [sub, ...rest] = argv;
	// One usage block for all three subcommands, and one place that answers
	// `--help`. Before the shared parser, `index --help` was an unknown-flag
	// error and `query --help` was a search for the literal string "--help":
	// both told the operator to try the flag they had just tried (docs/d121).
	if (!sub || sub === "-h" || sub === "--help" || asksForHelp(rest)) {
		process.stdout.write(USAGE);
		return;
	}
	switch (sub) {
		case "index":
			await cmdIndex(rest);
			break;
		case "serve":
			await cmdServe(rest);
			break;
		case "query":
			await cmdQuery(rest);
			break;
		default:
			throw Object.assign(new Error("unknown subcommand (try --help)"), {
				sub,
			});
	}
}

await runEntry("search-references", () => main(process.argv.slice(2)));
