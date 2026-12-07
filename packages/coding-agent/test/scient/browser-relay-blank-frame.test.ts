import { expect, test } from "bun:test";
import { onForeignFramesHidden, pastForeignFrames } from "../../../browser-relay/extension/foreign-frames";

const CARD_URL = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/notification.html";

function frame(srcdoc: string | null, documentUrl?: string, sandbox?: string) {
	const attributes = new Map([["src", CARD_URL]]);
	if (srcdoc !== null) attributes.set("srcdoc", srcdoc);
	if (sandbox !== undefined) attributes.set("sandbox", sandbox);
	return {
		tagName: "IFRAME",
		writes: [] as string[],
		style: { setProperty() {} },
		addEventListener() {},
		get contentDocument() {
			return documentUrl ? { URL: documentUrl } : null;
		},
		getAttribute(name: string) {
			return attributes.get(name) ?? null;
		},
		setAttribute(name: string, value: string) {
			attributes.set(name, value);
			this.writes.push(value);
		},
	};
}

test("retries an uncommitted save-card navigation once and reports it once", async () => {
	const saveCard = frame(null, undefined, "allow-scripts\tALLOW-SAME-ORIGIN");
	const settled = frame("", "about:srcdoc");
	const sandboxed = frame("", undefined, "allow-scripts");
	const inheritedSandbox = frame("");
	const authored = frame("<p>Keep this page content</p>");
	const globals = ["chrome", "document", "origin"].map(
		name => [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
	);
	const contexts = [
		{ origin: "https://example.test", elements: [saveCard, settled, sandboxed, authored] },
		{ origin: "null", elements: [inheritedSandbox] },
	];
	let notices = 0;
	let attempts = 0;
	try {
		Reflect.set(globalThis, "chrome", {
			dom: { openOrClosedShadowRoot: () => null },
			runtime: { id: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" },
			scripting: {
				async executeScript({
					target,
					func,
					args,
				}: {
					target: { allFrames?: boolean };
					func: (self: string) => unknown;
					args: [string] | [string[], number, number];
				}) {
					if (!target.allFrames) {
						expect(args[0]).toEqual([CARD_URL]);
						return [{ result: [{ url: CARD_URL, title: "Save fixture" }] }];
					}
					return contexts.map(({ origin, elements }, frameId) => {
						Reflect.set(globalThis, "origin", origin);
						Reflect.set(globalThis, "document", {
							createTreeWalker: () => {
								const remaining = elements.values();
								return { nextNode: () => remaining.next().value };
							},
						});
						return { frameId, result: func(String(args[0])) };
					});
				},
			},
		});
		onForeignFramesHidden((_tab, frames) => {
			notices += frames.length;
		});
		await pastForeignFrames(1, async () => {
			// After the retry, a late commit that upstream's load listener empties again earns no second retry,
			// and further refusals cannot reload a permanently unreadable frame indefinitely.
			if (++attempts === 3) saveCard.setAttribute("srcdoc", "");
			if (attempts < 5) throw new Error("Cannot access a chrome-extension:// URL of different extension");
		});

		expect(saveCard.writes).toEqual(["", " ", ""]);
		expect(saveCard.getAttribute("src")).toBe(CARD_URL);
		expect([settled, sandboxed, inheritedSandbox, authored].map(owner => owner.writes)).toEqual([[], [], [], []]);
		expect(authored.getAttribute("srcdoc")).toBe("<p>Keep this page content</p>");
		expect(notices).toBe(1);
	} finally {
		onForeignFramesHidden(() => {});
		for (const [name, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, name, descriptor);
			else Reflect.deleteProperty(globalThis, name);
		}
	}
});
