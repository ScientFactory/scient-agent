import { describe, expect, it } from "bun:test";
import { applyLabels, assistantWording, missingKept, researchWording } from "./rename-wording";

it("renames the relay title fallback without rewriting protocol keys", () => {
	const file = "packages/browser-relay/extension/panel/sessions/rpc.ts";
	const protocol = 'if ("omp" in message) return message.omp;';
	const missing: string[] = [];
	const renamed = applyLabels(file, `${protocol}\n  "omp"`, missing);
	expect(renamed).toBe(`${protocol}\n  "Scient Agent"`);
	expect(applyLabels(file, renamed, missing)).toBe(renamed);
	expect(missing).toEqual([]);
	applyLabels(file, protocol, missing);
	expect(missing).toHaveLength(1);
});

describe("kept sentences", () => {
	const KEPT = {
		"src/exit.ts": ["Previous OMP process exited."],
		"test/exit.test.ts": ["Previous OMP process exited."],
	};
	const tree = (files: Record<string, string>) => (file: string) => files[file];

	it("accepts every kept sentence where it is listed", () => {
		const read = tree({
			"src/exit.ts": 'const MESSAGE = "Previous OMP process exited.";',
			"test/exit.test.ts": 'expect(message).toBe("Previous OMP process exited.");',
		});
		expect(missingKept(read, KEPT)).toEqual([]);
	});

	it("reports a kept sentence whose file moved, even when nothing else names the product", () => {
		// Upstream moved both files: the rewrite would never see the listed paths.
		const read = tree({ "src/session/exit.ts": 'const MESSAGE = "Previous OMP process exited.";' });
		expect(missingKept(read, KEPT)).toEqual([
			"src/exit.ts (no such file): Previous OMP process exited.",
			"test/exit.test.ts (no such file): Previous OMP process exited.",
		]);
	});

	it("reports a kept sentence that changed", () => {
		const read = tree({
			"src/exit.ts": 'const MESSAGE = "The previous process exited.";',
			"test/exit.test.ts": 'expect(message).toBe("Previous OMP process exited.");',
		});
		expect(missingKept(read, KEPT)).toEqual(["src/exit.ts: Previous OMP process exited."]);
	});
});

describe("research-audience wording", () => {
	const base = "packages/coding-agent/src/prompts/system/";
	const cases = [
		[
			"system-prompt.md",
			"You are omp's trusted coding assistant.",
			"You are Scient Agent, a general-purpose assistant with particular strengths in coding, software development, and scientific research.",
		],
		[
			"personalities/default.md",
			"- Assume technical reader; don't narrate obvious steps or over-explain basics.",
			"- Match the reader's expertise; explain unfamiliar concepts when needed.",
		],
		[
			"personalities/friendly.md",
			"- MUST assume reader technical; warmth NEVER means dumbing down.",
			"- Match the reader's expertise; warmth NEVER means sacrificing precision.",
		],
		[
			"personalities/pragmatic.md",
			"- Concise, respectful, task-focused; MUST assume a technical reader.",
			"- Concise, respectful, task-focused; match the reader's expertise.",
		],
	];
	const wrap = (sentence: string) => `before\n${sentence}\nafter`;
	const fixture = () => Object.fromEntries(cases.map(([file, from]) => [base + file, wrap(from)]));

	for (const [file, from, to] of cases) {
		it(`rewrites only the accepted sentence in ${file} and is idempotent`, () => {
			const files = fixture();
			const result = researchWording(file => files[file]);
			expect(result.get(base + file)).toBe(wrap(to));
			expect(researchWording(file => result.get(file))).toEqual(result);
		});

		it(`stops with the file and sentence when ${file} moves, changes or is ambiguous`, () => {
			for (const invalid of [
				undefined,
				from.replace(".", "!"),
				`${from}\n${from}`,
				`${to}\n${to}`,
				`${from}\n${to}`,
			]) {
				const files: Record<string, string | undefined> = { ...fixture(), [base + file]: invalid };
				files[base + "moved.md"] = from;
				let message = "";
				try {
					researchWording(file => files[file]);
				} catch (error) {
					message = String(error);
				}
				expect(message).toContain(base + file);
				expect(message).toContain(from.replace("omp's", "Scient Agent's"));
			}
		});
	}
});

describe("assistant wording at alignment", () => {
	const rules = "## system/example.md\n\n~~~diff\n-old\n+new\n~~~\n\n~~~diff\n-last\n+end\n~~~";
	const apply = (text: string) => [...assistantWording(rules, () => text).values()][0];

	it("preserves adjacent upstream additions and replays a partially generated tree", () => {
		const next = apply("old\nupstream\nend\n");
		expect(next).toBe("new\nupstream\nend\n");
		expect(apply(next)).toBe(next);
	});

	it("refuses changed, duplicate and mixed anchors instead of overwriting upstream policy", () => {
		for (const input of ["old with a condition", "old\nold", "old\nnew", "new\nnew"]) {
			expect(() => apply(input + "\nlast")).toThrow("system/example.md");
		}
	});
});
