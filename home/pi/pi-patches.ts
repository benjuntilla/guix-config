/**
 * Applies home/pi/patches when Pi starts (patch.ts), so patches survive Pi reinstalling a
 * package and hosts without Guix Home get them too. It is the first entry in settings.json
 * "packages": Pi installs every package, then loads extensions in that order, so this runs
 * before the packages it patches are imported.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { applyAll } from "./patch.ts";

export default function (pi: ExtensionAPI) {
	let { patched, errors } = applyAll();
	pi.on("session_start", async (_event, ctx) => {
		if (patched.length) ctx.ui.notify(`Patched ${patched.join(", ")}`, "info");
		for (const e of errors) ctx.ui.notify(`Pi patch failed, loaded unpatched: ${e}`, "warning");
		// Once per process, not on every session switch
		patched = [];
		errors = [];
	});
}
