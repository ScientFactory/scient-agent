/**
 * DOM helpers for the overlay. Everything is built with `createElement`, never markup strings, so a page's Trusted
 * Types policy can't refuse it.
 */

const SVG_NS = "http://www.w3.org/2000/svg";

// scient(SA-BRAND): begin - Share a small embedded icon with the favicon on arbitrary pages.
declare const SCIENT_RELAY_ICON: string;
export const MARK_HREF = SCIENT_RELAY_ICON;
// scient(SA-BRAND): end

/** Create an HTML element with a class and children. */
export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className: string,
	...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	node.append(...children);
	return node;
}

/** Create an SVG element with attributes and children. */
export function svg<K extends keyof SVGElementTagNameMap>(
	tag: K,
	attributes: Record<string, string>,
	...children: SVGElement[]
): SVGElementTagNameMap[K] {
	const node = document.createElementNS(SVG_NS, tag);
	for (const name in attributes) node.setAttribute(name, attributes[name]);
	node.append(...children);
	return node;
}

/** A 16×16 line icon in the current text color. */
export function icon(...shapes: SVGElement[]): SVGSVGElement {
	return svg(
		"svg",
		{
			class: "icon",
			viewBox: "0 0 16 16",
			fill: "none",
			stroke: "currentColor",
			"stroke-width": "1.5",
			"stroke-linecap": "round",
			"stroke-linejoin": "round",
			"aria-hidden": "true",
		},
		...shapes,
	);
}

// scient(SA-BRAND): begin - Keep the overlay API and use the Scient toolbar artwork.
export function ompMark(): HTMLImageElement {
	const mark = el("img", "mark");
	mark.alt = "";
	mark.src = MARK_HREF;
	return mark;
}
// scient(SA-BRAND): end

/** Longest a wait for painted frames may take; rAF never fires in a tab that stops rendering mid-wait. */
const FRAME_WAIT_LIMIT_MS = 250;

/**
 * Resolve once `count` animation frames have been produced, so style changes made before the call are on screen.
 * A hidden tab paints nothing, so there it resolves on the next task.
 */
export function afterFrames(count: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	if (document.visibilityState === "hidden") {
		setTimeout(resolve, 0);
		return promise;
	}
	const step = (left: number): void => {
		if (left === 0) resolve();
		else requestAnimationFrame(() => step(left - 1));
	};
	step(count);
	setTimeout(resolve, FRAME_WAIT_LIMIT_MS);
	return promise;
}

/** Whether to place things directly instead of animating: reduced motion is on, or the tab isn't being painted. */
export function skipMotion(): boolean {
	return document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;
}
