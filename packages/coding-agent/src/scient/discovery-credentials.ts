import { AsyncLocalStorage } from "node:async_hooks";
const policy = new AsyncLocalStorage<boolean>();
export function withoutCommandCredentials<T>(run: () => T): T {
	return policy.run(true, run);
}
export function commandCredentialsDisabled(): boolean {
	return policy.getStore() === true;
}

export function withDiscoveryCredentials<T>(allow: boolean, run: () => T): T {
	return policy.run(!allow, run);
}
