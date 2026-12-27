import { AsyncLocalStorage } from "node:async_hooks";

const running = new AsyncLocalStorage<object>();

/**
 * Runs a tool so that it can tell which dispatch it belongs to even when its host gives it no execution
 * context, or one of its own without the loop's {@link ToolCallContext.dispatch}.
 */
export function withToolDispatch<T>(dispatch: object, execute: () => T): T {
	return running.run(dispatch, execute);
}

/** The dispatch the agent loop is executing here, if any. */
export function currentToolDispatch(): object | undefined {
	return running.getStore();
}
