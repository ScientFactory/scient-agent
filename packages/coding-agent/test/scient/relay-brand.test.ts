import { expect, it } from "bun:test";
import { relayExtensionFiles } from "@oh-my-pi/pi-coding-agent/tools/browser/relay/extension-files";
import { SCIENT_AGENT_SYMBOL_SVG } from "@oh-my-pi/pi-utils/scient/brand";

it("packages the Scient symbol and keeps the old glyph out of every relay surface", async () => {
	const files = await relayExtensionFiles("1.0.0");
	expect(files["scient/symbol.svg"]).toBe(SCIENT_AGENT_SYMBOL_SVG);
	expect(files["scient/desktop.html"]).toContain('src="symbol.svg"');
	expect(files["panel.js"]).toContain("scient/symbol.svg");
	expect(files["offscreen.js"]).toContain("scient/symbol.svg");

	const icon = files["icons/omp-32.png"];
	if (!Buffer.isBuffer(icon)) throw new Error("Missing relay toolbar icon");
	const dataUrl = `data:image/png;base64,${icon.toBase64()}`;
	for (const name of ["overlay.js", "panel.css"]) {
		const surface = files[name];
		expect(typeof surface === "string" && surface.includes(dataUrl), name).toBe(true);
	}

	// The upstream mark is drawn separately in SVG, CSS masks and on the GIF canvas.
	const oldGlyph = "M10 14h44v9H43v33h-9V23h-9v22h-9V23H10z";
	for (const [name, content] of Object.entries(files)) {
		if (typeof content !== "string") continue;
		expect(content.includes(oldGlyph), name).toBe(false);
		expect(content.includes(encodeURIComponent(oldGlyph)), name).toBe(false);
	}
});
