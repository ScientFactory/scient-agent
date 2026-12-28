/**
 * The RPC server over a real session whose UserPromptSubmit hook refuses text holding `SECRET-PLAN`.
 * Each judged text and each model request is one line of `hooks.jsonl` and `requests.jsonl` in the folder it runs in;
 * user text in a request that no hook let through is a line of `unjudged.jsonl`.
 */
import * as fs from "node:fs";
import { runRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { HookSessions, InProcessHooks } from "../helpers/hook-session";
import { auditFindings } from "../helpers/judged-text";

const record = (file: string, value: unknown) => fs.appendFileSync(file, `${JSON.stringify(value)}\n`);

const hooks = new InProcessHooks();
hooks.onPrompt = text => {
	record("hooks.jsonl", text);
	return text.includes("SECRET-PLAN") ? { deny: "Keep plans out." } : undefined;
};
const { session } = await new HookSessions().create({
	hooks,
	persist: true,
	reply: (_index, context) => {
		record("requests.jsonl", context.messages);
		for (const finding of auditFindings()) record("unjudged.jsonl", finding);
		return { content: ["done"] };
	},
});
await runRpcMode(session);
