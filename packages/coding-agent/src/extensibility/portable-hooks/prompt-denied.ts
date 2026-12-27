/** A request a UserPromptSubmit hook refused; nothing of it reaches the agent (spec §7.3.5). */
export class PluginHookPromptDeniedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "PluginHookPromptDeniedError";
	}
}
