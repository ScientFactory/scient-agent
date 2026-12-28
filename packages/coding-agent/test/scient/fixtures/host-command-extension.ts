import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";

/** An extension a host loads itself and hands to a session. */
export default function hostCommand(pi: ExtensionAPI): void {
	pi.registerCommand("host-command", { description: "from the host", handler: async () => {} });
}
