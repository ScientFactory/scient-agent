import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { Skill } from "../../src/extensibility/skills";
import { buildSystemPrompt } from "../../src/system-prompt";

function skill(name: string, provider: string, pluginName?: string): Skill {
	return {
		name,
		description: `${name} ${"does a specific thing for this plugin. ".repeat(12)}`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: provider,
		_source: { provider, providerName: provider, path: `/skills/${name}/SKILL.md`, level: "user", pluginName },
	};
}

it("lists the largest plugins by name past the budget while the person's own skills keep descriptions", async () => {
	const own = skill("lab-notes", "native");
	const vercel = Array.from({ length: 40 }, (_, i) => skill(`deploy-${i}`, "codex-plugins", "vercel@openai-curated"));
	const figma = Array.from({ length: 3 }, (_, i) => skill(`figma/frame-${i}`, "claude-plugins", "figma"));
	await using project = await TempDir.create("@scient-skill-listing-");
	const prompt = await buildSystemPrompt({
		cwd: project.path(),
		contextFiles: [],
		rules: [],
		toolNames: ["read"],
		skills: [...vercel.slice(0, 20), own, ...figma, ...vercel.slice(20)],
	});
	const text = prompt.systemPrompt.join("\n");
	expect(text).toContain(`- lab-notes: ${own.description.trim()}`);
	expect(text).toContain(`- vercel@openai-curated (40 skills): ${vercel.map(s => s.name).join(", ")}\n`);
	expect(text).not.toContain("- deploy-0:");
	// The smaller plugin keeps its descriptions once the list fits.
	expect(text).toContain("- figma/frame-0: figma/frame-0 does");
	const sources = prompt.sources!.sources.filter(source => source.kind === "skills").map(source => source.label);
	expect(sources).toEqual(["vercel@openai-curated (40 skills)", "lab-notes", ...figma.map(s => s.name)]);
});

it("never collapses a plugin whose summary row would be larger than its original line", async () => {
	const own = Array.from({ length: 40 }, (_, i) => skill(`own-${i}`, "native"));
	const tiny: Skill = {
		...skill("ping", "codex-plugins", "very-long-plugin-name@openai-curated"),
		description: "Check health.",
	};
	await using project = await TempDir.create("@scient-skill-listing-tiny-");
	const prompt = await buildSystemPrompt({
		cwd: project.path(),
		contextFiles: [],
		rules: [],
		toolNames: ["read"],
		skills: [...own, tiny],
	});
	const text = prompt.systemPrompt.join("\n");
	expect(text).toContain("- ping: Check health.");
	expect(text).not.toContain("very-long-plugin-name@openai-curated (1 skill)");
});
