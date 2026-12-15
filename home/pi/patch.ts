#!/usr/bin/env node
// Apply home/pi/patches to the npm packages Pi installed in <agent dir>/npm/node_modules.
//
// patches/<name>@<version>/ holds *.patch files, applied in file-name order as one
// `git apply`, and an optional files/ tree copied over the package root afterwards, with
// @@PI_HOME@@ replaced by this directory. A stamp in the package records what was applied,
// so a run with nothing new to do only hashes a few files. When the patches changed, or
// the package is half patched, the pristine package comes back from `npm pack` first.
//
// Guix Home runs this on reconfigure (home/home.scm), and pi-patches.ts runs it when Pi
// starts, which also covers hosts without Guix and packages Pi reinstalled.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const PI_HOME = dirname(fileURLToPath(import.meta.url));
const STAMP = ".pi-patches";

export type Result = { patched: string[]; errors: string[] };

const files = (dir: string): string[] =>
	readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((e) => e.isFile())
		.map((e) => join(e.parentPath, e.name))
		.sort();

/** Each patches/<name>@<version> directory, scoped names one level deeper. */
export function patchSets(patchesDir = join(PI_HOME, "patches")) {
	if (!existsSync(patchesDir)) return [];
	const dirs = readdirSync(patchesDir, { withFileTypes: true })
		.filter((e) => e.isDirectory())
		.flatMap((e) =>
			e.name.startsWith("@")
				? readdirSync(join(patchesDir, e.name), { withFileTypes: true })
						.filter((s) => s.isDirectory())
						.map((s) => `${e.name}/${s.name}`)
				: [e.name],
		);
	return dirs.map((rel) => {
		const at = rel.lastIndexOf("@");
		return { name: rel.slice(0, at), version: rel.slice(at + 1), dir: join(patchesDir, rel) };
	});
}

function apply(pkg: string, patches: string[], check: boolean) {
	if (!patches.length) return;
	// Never let git treat a surrounding repository as the root the patch paths are relative to
	execFileSync("git", ["apply", ...(check ? ["--check"] : []), "--whitespace=error", ...patches], {
		cwd: pkg,
		stdio: ["ignore", "ignore", "pipe"],
		env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(pkg) },
	});
}

function restorePristine(pkg: string, name: string, version: string) {
	const tmp = mkdtempSync(join(tmpdir(), "pi-patch-"));
	try {
		execFileSync("npm", ["pack", `${name}@${version}`, "--pack-destination", tmp], { stdio: ["ignore", "ignore", "pipe"] });
		const tarball = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
		if (!tarball) throw new Error(`npm pack ${name}@${version} wrote no tarball`);
		execFileSync("tar", ["-xzf", join(tmp, tarball), "-C", tmp]);
		for (const e of readdirSync(pkg)) if (e !== "node_modules") rmSync(join(pkg, e), { recursive: true, force: true });
		cpSync(join(tmp, "package"), pkg, { recursive: true });
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
}

export function applyAll(agentDir = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi/agent"), patchesDir?: string): Result {
	const result: Result = { patched: [], errors: [] };
	for (const { name, version, dir } of patchSets(patchesDir)) {
		const pkg = join(agentDir, "npm/node_modules", name);
		// Not installed here (yet): Pi installs it on start, and the next run patches it
		if (!existsSync(join(pkg, "package.json"))) continue;
		const id = `${name}@${version}`;
		try {
			const installed = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
			if (installed !== version) throw new Error(`installed ${installed}, patches are for ${version}; pin npm:${id} in settings.json or move the patches`);
			const all = files(dir);
			const hash = createHash("sha256").update(PI_HOME);
			for (const f of all) hash.update(relative(dir, f)).update("\0").update(readFileSync(f));
			const stamp = hash.digest("hex");
			const stampFile = join(pkg, STAMP);
			if (existsSync(stampFile) && readFileSync(stampFile, "utf8") === stamp) continue;

			const patches = all.filter((f) => f.endsWith(".patch") && !relative(dir, f).startsWith("files/"));
			try {
				apply(pkg, patches, true);
			} catch {
				restorePristine(pkg, name, version);
			}
			apply(pkg, patches, false);
			const overlay = join(dir, "files");
			if (existsSync(overlay))
				for (const f of files(overlay)) {
					const to = join(pkg, relative(overlay, f));
					cpSync(f, to);
					writeFileSync(to, readFileSync(to, "utf8").replaceAll("@@PI_HOME@@", PI_HOME));
				}
			writeFileSync(stampFile, stamp);
			result.patched.push(id);
		} catch (error: any) {
			const detail = error?.stderr?.toString().trim() || error?.message || String(error);
			result.errors.push(`${id}: ${detail}`);
		}
	}
	return result;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
	const { patched, errors } = applyAll();
	for (const id of patched) console.log(`Patched ${id}`);
	for (const e of errors) console.error(`pi patch failed: ${e}`);
	process.exitCode = errors.length ? 1 : 0;
}
