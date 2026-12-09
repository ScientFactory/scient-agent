// CI PROBE (do not merge): per-encoding cold cost of the native tokenizers on the hosted runner,
// measured inside the same parallel natives suite where native.test.ts's every-Encoding sweep
// timed out (5604 ms and 6482 ms against Bun's 5000 ms default on darwin-arm64 main pushes).
import { describe, expect, it } from "bun:test";
import { countTokens, Encoding } from "../../native/index.js";

describe("tokenizer cold-init probe", () => {
	it("prints each encoding's first and second call", () => {
		const started = performance.now();
		const lines: string[] = [];
		for (const encoding of Object.values(Encoding)) {
			const t0 = performance.now();
			expect(countTokens("hello", encoding)).toBeGreaterThan(0);
			const cold = performance.now() - t0;
			const t1 = performance.now();
			countTokens("hello", encoding);
			const warm = performance.now() - t1;
			lines.push(
				`[tokenizer-probe] ${String(encoding)} cold=${cold.toFixed(1)}ms warm=${warm.toFixed(2)}ms elapsed=${(performance.now() - started).toFixed(0)}ms rss=${Math.round(process.memoryUsage.rss() / 1e6)}MB`,
			);
		}
		console.error(`${lines.join("\n")}\n[tokenizer-probe] total=${(performance.now() - started).toFixed(0)}ms`);
	}, 120_000);
});
