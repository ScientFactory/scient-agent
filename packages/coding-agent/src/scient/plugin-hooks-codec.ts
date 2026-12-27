/** How plugin hooks reach a subagent in a worker thread: their definitions, and the root session they report. */
import { PortableHooks, type PortableHookPlugin } from "../extensibility/portable-hooks";
import type { RpcCodec } from "../thread/rpc";

interface WirePortableHooks {
	readonly plugins: readonly PortableHookPlugin[];
	readonly rootSessionId: string | undefined;
}

function isWirePortableHooks(value: unknown): value is WirePortableHooks {
	return typeof value === "object" && value !== null && Array.isArray(Reflect.get(value, "plugins"));
}

export const portableHooksCodec: RpcCodec<PortableHooks> = {
	kind: "agent-plugin-hooks",
	is: value => value instanceof PortableHooks,
	encode: ({ plugins, rootSessionId }): WirePortableHooks => ({ plugins, rootSessionId }),
	decode: data => {
		if (!isWirePortableHooks(data)) throw new Error("agent-plugin-hooks: malformed wire value");
		const hooks = new PortableHooks(data.plugins);
		const { rootSessionId } = data;
		if (rootSessionId !== undefined) hooks.bindRootSession(() => rootSessionId);
		return hooks;
	},
};
