/**
 * The check at the end of every route: what a stand-in model is sent, and what a session keeps, holds no
 * user text the UserPromptSubmit hooks did not let through. A suite that sends its requests through
 * {@link auditRequest} thereby looks for unjudged routes, whatever it was written to test.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";

const approved = new Set<string>();
const refused = new Set<string>();
const violations: string[] = [];

const judge = ExtensionRunner.prototype.emitPortablePromptSubmit;
ExtensionRunner.prototype.emitPortablePromptSubmit = async function (prompt, signal) {
	const outcome = await judge.call(this, prompt, signal);
	if (this.portableHooks?.handles("UserPromptSubmit")) {
		(outcome?.denial === undefined ? approved : refused).add(prompt.trim());
	}
	return outcome;
};

/**
 * Words only a user's text holds in these suites. They are looked for in the prompts the agent writes around
 * what a user typed as well, which carry no sign of whose text is inside.
 */
const USER_WORDS = /\b(?:SECRET|NOTE)-[A-Z0-9]+\b/g;

/** Product text that is sent as part of the user's turn: notices beside their message, files and commands they ran. */
const PRODUCT_TEXT = /^(?:<attachment|<image_|<file path=|<system-|Ran `)/;

const textOf = (message: Message | AgentMessage): string => {
	const content: unknown = "content" in message ? message.content : undefined;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map(part => (part?.type === "text" ? String(part.text) : "")).join("\n");
};
const letThrough = (text: string) => [...approved].some(prompt => prompt !== "" && text.includes(prompt));

function audit(where: string, messages: readonly (Message | AgentMessage)[]): void {
	for (const message of messages) {
		if (message.role === "assistant" || message.role === "toolResult") continue;
		const text = textOf(message).trim();
		if (!text) continue;
		const users = "attribution" in message && message.attribution === "user" && !PRODUCT_TEXT.test(text);
		if (users && !letThrough(text)) violations.push(`${where}: unjudged ${JSON.stringify(text)}`);
		for (const word of text.match(USER_WORDS) ?? []) {
			if (![...approved].some(prompt => prompt.includes(word))) {
				violations.push(`${where}: unjudged ${word} in ${JSON.stringify(text)}`);
			}
		}
		for (const prompt of refused) {
			if (prompt && text.includes(prompt) && ![...approved].some(other => other.includes(prompt))) {
				violations.push(`${where}: refused ${JSON.stringify(prompt)}`);
			}
		}
	}
}

/** Checks one model request, of any kind, as the model receives it. */
export const auditRequest = (messages: readonly Message[]): void => audit("request", messages);

/** Checks what a session stores: every later request, summary, title and recap is made of it. */
export const auditStored = (messages: readonly AgentMessage[]): void => audit("session", messages);

/** What the audit found so far, for a process whose test runs elsewhere. */
export const auditFindings = (): readonly string[] => violations;

/** Ends one test: throws what the audit found, and forgets what this test submitted. */
export function settleAudit(): void {
	const found = violations.splice(0);
	approved.clear();
	refused.clear();
	if (found.length > 0) throw new Error(`User text no hook let through:\n${[...new Set(found)].join("\n")}`);
}
