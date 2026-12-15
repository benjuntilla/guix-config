// Off-profile check of patch.ts against the real pi-away package and its patch. Never touches ~/.pi.
// node --test home/pi/patch.test.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { applyAll, PI_HOME, patchSets } from "./patch.ts";

let tmp: string;
let patches: string;
let pkg: string;
const away = () => readFileSync(join(pkg, "extensions/away.ts"), "utf8");

before(() => {
	tmp = mkdtempSync(join(tmpdir(), "pi-patch-check-"));
	// Only pi-away's patches, so the other packages' sets don't count as "not installed" by accident
	patches = join(tmp, "patches");
	cpSync(join(PI_HOME, "patches/pi-away@0.1.5"), join(patches, "pi-away@0.1.5"), { recursive: true });
	execFileSync("npm", ["install", "pi-away@0.1.5", "--prefix", join(tmp, "npm"), "--legacy-peer-deps", "--no-audit", "--no-fund"], { stdio: "pipe" });
	pkg = join(tmp, "npm/node_modules/pi-away");
});

after(() => tmp && rmSync(tmp, { recursive: true, force: true }));

test("finds plain and scoped patch sets", () => {
	const sets = patchSets().map((s) => `${s.name}@${s.version}`);
	assert.ok(sets.includes("pi-away@0.1.5"));
	assert.ok(sets.includes("pi-antigravity@0.17.0"));
});

test("applies once, then does nothing", () => {
	assert.match(away(), /※ recap: /);
	assert.deepEqual(applyAll(tmp, patches), { patched: ["pi-away@0.1.5"], errors: [] });
	assert.doesNotMatch(away(), /※ recap: /);
	assert.deepEqual(applyAll(tmp, patches), { patched: [], errors: [] });
});

test("changed patches start again from the pristine package, then add the overlay", () => {
	mkdirSync(join(patches, "pi-away@0.1.5/files"));
	writeFileSync(join(patches, "pi-away@0.1.5/files/where.txt"), "@@PI_HOME@@\n");
	assert.deepEqual(applyAll(tmp, patches), { patched: ["pi-away@0.1.5"], errors: [] });
	assert.doesNotMatch(away(), /※ recap: /);
	assert.equal(readFileSync(join(pkg, "where.txt"), "utf8"), `${PI_HOME}\n`);
});

test("a reinstalled (unpatched) package is patched again", () => {
	execFileSync("npm", ["install", "pi-away@0.1.5", "--prefix", join(tmp, "npm"), "--force", "--legacy-peer-deps", "--no-audit", "--no-fund"], { stdio: "pipe" });
	rmSync(join(pkg, ".pi-patches"), { force: true });
	assert.deepEqual(applyAll(tmp, patches), { patched: ["pi-away@0.1.5"], errors: [] });
	assert.doesNotMatch(away(), /※ recap: /);
});

test("another installed version is an error, not a guess", () => {
	const manifest = join(pkg, "package.json");
	writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"version": "0.1.5"', '"version": "0.1.6"'));
	const { patched, errors } = applyAll(tmp, patches);
	assert.deepEqual(patched, []);
	assert.match(errors[0], /installed 0\.1\.6, patches are for 0\.1\.5/);
});

test("packages that aren't installed are skipped quietly", () => {
	assert.deepEqual(applyAll(join(tmp, "nowhere"), patches), { patched: [], errors: [] });
});
