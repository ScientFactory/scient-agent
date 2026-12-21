/** Return the fallback at the deadline and release the timer when either side settles. */
export async function within<T, F>(promise: Promise<T>, ms: number, fallback: F): Promise<T | F> {
	const deadline = Promise.withResolvers<F>();
	const timer = setTimeout(() => deadline.resolve(fallback), ms);
	try {
		return await Promise.race([promise, deadline.promise]);
	} finally {
		clearTimeout(timer);
	}
}
