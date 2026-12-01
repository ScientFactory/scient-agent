import { expect, test } from "bun:test";
import { VisionRequestOrder } from "../../src/scient/vision-request-order";

test("older images can prepare early but cannot start before the newest image", async () => {
	const requests = new VisionRequestOrder();
	const newest = requests.reserve();
	const older = requests.reserve();
	const starts: string[] = [];
	const newestResponse = Promise.withResolvers<void>();

	const olderResult = older.start(async () => {
		starts.push("older");
	});
	await Promise.resolve();
	expect(starts).toEqual([]);

	const newestResult = newest.start(() => {
		starts.push("newest");
		return newestResponse.promise;
	});
	try {
		await olderResult;
		expect(starts).toEqual(["newest", "older"]);
	} finally {
		newestResponse.resolve();
		await newestResult;
	}
});

test("a cached or skipped image releases its slot without jumping earlier images", async () => {
	const requests = new VisionRequestOrder();
	const newest = requests.reserve();
	const cached = requests.reserve();
	const older = requests.reserve();
	const starts: string[] = [];

	cached.release();
	const olderResult = older.start(async () => {
		starts.push("older");
	});
	await Promise.resolve();
	expect(starts).toEqual([]);

	newest.release();
	await olderResult;
	expect(starts).toEqual(["older"]);
});
