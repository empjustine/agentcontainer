/**
 * @fileoverview no-animations extension
 *
 * Disables all animations, spinners, and throbbers in pi-coding-agent's TUI.
 * Designed for Termux and other terminals where cursor-positioning animation
 * frames cause constant screen flashing and waste bandwidth.
 *
 * What it does:
 *   1. Sets the streaming working indicator to a static dot (or hides it)
 *   2. Hides the working loader row entirely
 *   3. Patches BorderedLoader so extension dialogs also use static indicators
 *
 * Usage:
 *   pi --extension ~/.pi/extensions/no-animations
 *
 * License: MIT
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BorderedLoader } from "@earendil-works/pi-coding-agent";

// One frame on purpose: the value itself is the contract — any multi-frame
// array is what a terminal that flashes cannot afford.
const STATIC_INDICATOR = { frames: ["●"] };

let patched = false;

/**
 * Monkey-patch BorderedLoader so its internal Loader/CancellableLoader
 * uses a static indicator instead of spinning frames.
 *
 * BorderedLoader creates a CancellableLoader or Loader internally and stores
 * it in a private `loader` field. We intercept construction to set the
 * indicator on the created loader.
 */
function ensurePatched(): void {
	if (patched) return;
	patched = true;

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const Original = BorderedLoader as any;

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	BorderedLoader = function (...args: any[]) {
		// Reflect.construct, not `new Original(...)`: the wrapper is a plain
		// function, so `new` on it would bypass Original's new.target and
		// prototype wiring.
		const instance = Reflect.construct(Original, args) as BorderedLoader;

		// The loader field is private in pi's types; the @ts-expect-error is
		// the sanctioned crossing, and `loader` may be either loader kind, so
		// the setIndicator probe guards the call.
		// @ts-expect-error — accessing private field
		const loader = instance.loader;

		if (loader && typeof (loader as any).setIndicator === "function") {
			// @ts-expect-error — setIndicator is on Loader
			(loader as any).setIndicator(STATIC_INDICATOR);
		}

		return instance;
	} as unknown as typeof BorderedLoader;

	// The wrapper must keep Original's prototype so `instanceof BorderedLoader`
	// inside pi's own code still answers for wrappers and originals alike.
	Object.setPrototypeOf(BorderedLoader, Original);
	BorderedLoader.prototype = Original.prototype;
}

export default function (pi: ExtensionAPI): void {
	ensurePatched();

	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.setWorkingIndicator(STATIC_INDICATOR);
		ctx.ui.setWorkingVisible(false);
		ctx.ui.setStatus("no-animations", ctx.ui.theme.fg("dim", "●"));
	});

	pi.on("session_end", async (_event, ctx) => {
		ctx.ui.setWorkingIndicator();
		ctx.ui.setWorkingVisible(true);
		ctx.ui.setStatus("no-animations", undefined);
	});
}
