export type StartVisionRequest = <T>(request: () => Promise<T>) => Promise<T>;

/** Reserve priority when work is picked up, before asynchronous disk I/O can reorder it. */
export class VisionRequestOrder {
	#previous = Promise.resolve();

	reserve() {
		const previous = this.#previous;
		const { promise, resolve: release } = Promise.withResolvers<void>();
		this.#previous = previous.then(() => promise);
		const start: StartVisionRequest = async request => {
			await previous;
			try {
				return request();
			} finally {
				// Release at dispatch so responses can still complete concurrently.
				release();
			}
		};
		return { start, release };
	}
}
