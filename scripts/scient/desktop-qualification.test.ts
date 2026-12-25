import { expect, test } from "bun:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const workflow = Bun.YAML.parse(
	await Bun.file(new URL("../../.github/workflows/scient-desktop-qualification.yml", import.meta.url)).text(),
) as {
	jobs: { "notify-desktop": { steps: { run: string }[] } };
};
const steps = workflow.jobs["notify-desktop"].steps;
test("published sender fails explicitly without the cross-repo credential", async () => {
	const result = Bun.spawn(["bash", "-c", steps[0].run], {
		env: { ...process.env, DISPATCH_TOKEN: "" },
		stdout: "pipe",
		stderr: "pipe",
	});
	expect(await result.exited).toBe(1);
	expect(await new Response(result.stdout).text()).toContain("DESKTOP_QUALIFICATION_TOKEN");
});
test("published sender resolves the tag and sends the exact Desktop dispatch envelope", async () => {
	const dir = await mkdtemp(join(tmpdir(), "scient-dispatch-"));
	try {
		await mkdir(join(dir, "bin"));
		await writeFile(
			join(dir, "bin/gh"),
			`#!/bin/bash
set -euo pipefail
if [[ "$*" == *"/commits/"* ]]; then
 test "$GH_TOKEN" = read-only-agent-token
 printf '%s\\n' 1111111111111111111111111111111111111111
else
 test "$GH_TOKEN" = scoped-desktop-token
 test "$*" = "api --method POST repos/ScientFactory/scient-desktop/dispatches --input $RUNNER_TEMP/desktop-qualification.json"
 cp "$RUNNER_TEMP/desktop-qualification.json" "$RUNNER_TEMP/sent.json"
fi
`,
			{ mode: 0o755 },
		);
		const result = Bun.spawn(["bash", "-c", steps[1].run], {
			env: {
				...process.env,
				PATH: `${dir}/bin:${process.env.PATH}`,
				RUNNER_TEMP: dir,
				GH_TOKEN: "read-only-agent-token",
				DISPATCH_TOKEN: "scoped-desktop-token",
				GITHUB_REPOSITORY: "ScientFactory/scient-agent",
				RELEASE_TAG: "v0.2.10",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		expect(await result.exited).toBe(0);
		expect(await Bun.file(join(dir, "sent.json")).json()).toEqual({
			event_type: "scient-agent-release-published",
			client_payload: { tag: "v0.2.10", sha: "1".repeat(40), repository: "ScientFactory/scient-agent" },
		});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
