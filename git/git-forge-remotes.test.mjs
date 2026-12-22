/**
 * @fileoverview git-forge-remotes.test.mjs — the software-forge identity is
 * what becomes a mirror path, so the decoder must refuse what cannot name a
 * safe segment: a project id like `foo_.._123` derives the slug `..`, which
 * `softwareForgeMirrorRelPath` would turn into `foo/../repo.git` and redirect
 * the mirror target outside the farm. The https and glass shapes must also
 * carry their own protocol — an ssh: URL wearing the https path shape is not
 * an https remote. And resolveRepo's containment is on the REAL path:
 * existsAsMirror stats through symlinks, so a link pointing outside the farm
 * must not satisfy a read.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseSoftwareForgeRemote, softwareForgeMirrorRelPath } from "./lib/forge-remotes.mjs";
import { resolveRepo } from "./lib/farm-posture.mjs";

const UNIT_DIR = dirname(fileURLToPath(import.meta.url));
void UNIT_DIR;

const HOST = "fabrikam-contoso.developer.ocp.oraclecloud.com";

test("the three software-forge shapes still parse", () => {
	const ssh = parseSoftwareForgeRemote(`ssh://idcs-abc@example.com@${HOST}/fabrikam-contoso_my-proj_7008/we_connect_app.git`);
	assert.equal(ssh?.kind, "ssh");
	assert.equal(ssh?.projectSlug, "my-proj");
	assert.equal(softwareForgeMirrorRelPath(ssh), "fabrikam-contoso/my-proj/we_connect_app.git");

	const https = parseSoftwareForgeRemote(`https://user@example.com@${HOST}/fabrikam-contoso/s/fabrikam-contoso_my-proj_7008/scm/we_connect_app.git`);
	assert.equal(https?.kind, "https");
	assert.equal(https?.projectSlug, "my-proj");

	const glass = parseSoftwareForgeRemote(`https://${HOST}/fabrikam-contoso/#projects/my-proj/scm/we_connect_app.git/tree`);
	assert.equal(glass?.kind, "glass");
	assert.equal(glass?.projectSlug, "my-proj");
	assert.equal(glass?.projectId, null);
});

test("a project id that derives an unsafe slug is not a remote", () => {
	// slugFromProjectId("<org>_.._<n>", "<org>") is "..": the identity would
	// become <org>/../repo.git under the mirror root. (The https parser never
	// sees a literal ".." segment — the WHATWG URL parser normalizes it away;
	// the non-special ssh: scheme does not, which is why the component check
	// lives here.)
	const org = "fabrikam-contoso";
	assert.equal(
		parseSoftwareForgeRemote(`ssh://user@${HOST}/${org}_.._7008/repo.git`),
		null,
	);
	assert.equal(
		parseSoftwareForgeRemote(`https://${HOST}/${org}/s/${org}_.._7008/scm/repo.git`),
		null,
	);
	// A project id that is itself ".." is refused at the component check.
	assert.equal(parseSoftwareForgeRemote(`ssh://user@${HOST}/../repo.git`), null);
});

test("a dot-dot identity segment is not a remote", () => {
	assert.equal(
		parseSoftwareForgeRemote(`https://${HOST}/../s/my-org_my-proj_7008/scm/repo.git`),
		null,
	);
	assert.equal(
		parseSoftwareForgeRemote(`https://${HOST}/my-org/s/../scm/repo.git`),
		null,
	);
});

test("the https and glass shapes require their own protocol", () => {
	// The https path shape on an ssh: URL is not an https remote.
	assert.equal(
		parseSoftwareForgeRemote(`ssh://user@${HOST}/my-org/s/my-org_my-proj_7008/scm/repo.git`),
		null,
	);
	assert.equal(
		parseSoftwareForgeRemote(`http://${HOST}/my-org/s/my-org_my-proj_7008/scm/repo.git`),
		null,
	);
	// The glass fragment on a non-https URL is not a glass link either.
	assert.equal(
		parseSoftwareForgeRemote(`ssh://user@${HOST}/my-org/#projects/my-proj/scm/repo.git/tree`),
		null,
	);
});

/**
 * A farm root holding one real mirror, one intra-farm alias, and one link
 * pointing outside the farm.
 * @returns {{ root: string, outside: string, cleanup: () => void }}
 */
function farmFixture() {
	const base = mkdtempSync(join(tmpdir(), "forge-remotes-"));
	const root = join(base, "farm");
	const outside = join(base, "outside");
	const mirror = (dir) => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
	};
	mirror(join(root, "acme", "alpha.git"));
	mirror(join(outside, "x.git"));
	symlinkSync(join(root, "acme", "alpha.git"), join(root, "acme", "alias.git"));
	symlinkSync(join(outside, "x.git"), join(root, "acme", "evil.git"));
	return { root, outside, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test("resolveRepo reads intra-farm aliases but refuses a link pointing outside", () => {
	const f = farmFixture();
	try {
		assert.equal(resolveRepo(f.root, "acme/alpha"), join(f.root, "acme", "alpha.git"));
		// An alias that stays inside the farm is a farm member and still reads.
		assert.equal(resolveRepo(f.root, "acme/alias"), join(f.root, "acme", "alias.git"));
		// A link whose target is outside the farm is not: existsAsMirror stats
		// through it, so only the realpath check can refuse it.
		assert.throws(() => resolveRepo(f.root, "acme/evil"), /outside the farm/);
	} finally {
		f.cleanup();
	}
});
