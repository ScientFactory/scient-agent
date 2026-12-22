import { AsyncLocalStorage } from "node:async_hooks";
const policy = new AsyncLocalStorage<boolean>();
export function withoutCommandCredentials<T>(run: () => T): T {
	return policy.run(true, run);
}
export function commandCredentialsDisabled(): boolean {
	return policy.getStore() === true;
}
