/**
 * Keeps what a person or host submitted in the order it arrived while plugin hooks judge it (spec §7.3.5).
 *
 * Without hooks a submission is queued almost at once. A hook can take seconds, and a batch is judged
 * message by message, so later submissions could be queued, or even run, before it. Each submission
 * therefore takes a place on arrival. A queued message goes ahead of whatever arrived after it, and a
 * follow-up is held on its queue while an earlier submission is still undecided. The follow-ups of a
 * batch share its place, whether its first message started a run, was queued or was handled locally.
 *
 * Holding never blocks the caller or the running turn: a hook may be waiting for either.
 */
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";

/** How a submission asked to be delivered; `undefined` asks for a turn of its own. */
export type SubmissionDelivery = "steer" | "followUp" | "aside" | undefined;

export class SubmissionOrder {
	#last = 0;
	/** Undecided submissions by place, oldest first. */
	readonly #undecided = new Map<number, { delivery: SubmissionDelivery; settled: PromiseWithResolvers<void> }>();
	readonly #places = new WeakMap<AgentMessage, number>();

	/** The next place. What is already `queued` without one arrived earlier. */
	take(delivery: SubmissionDelivery, queued: readonly AgentMessage[]): number {
		for (const message of queued) {
			if (!this.#places.has(message)) this.#places.set(message, ++this.#last);
		}
		const place = ++this.#last;
		this.#undecided.set(place, { delivery, settled: Promise.withResolvers<void>() });
		return place;
	}

	/** The submission at `place` was queued, started, dropped or refused. Returns whether it was undecided. */
	settle(place: number | undefined): boolean {
		const entry = place === undefined ? undefined : this.#undecided.get(place);
		if (place === undefined || !entry) return false;
		this.#undecided.delete(place);
		entry.settled.resolve();
		return true;
	}

	/** Lets later steers pass the submission at `place` when it is `waiting` for more than its hooks. */
	yield(place: number | undefined, waiting: boolean): void {
		if (place !== undefined && waiting) this.#undecided.get(place)?.settled.resolve();
	}

	/** Whether `message` must stay queued because an earlier submission is undecided. */
	holds(message: AgentMessage | undefined): boolean {
		if (!message || this.#undecided.size === 0) return false;
		const place = this.#places.get(message);
		if (place === undefined) return false;
		for (const undecided of this.#undecided.keys()) return undecided < place;
		return false;
	}

	/** Settles once every earlier submission with the same `delivery` is decided. */
	async earlier(place: number, delivery: SubmissionDelivery): Promise<void> {
		const waits = [...this.#undecided]
			.filter(([other, entry]) => other < place && entry.delivery === delivery)
			.map(([, entry]) => entry.settled.promise);
		if (waits.length > 0) await Promise.all(waits);
	}

	/**
	 * Gives `group`, just queued, its `place`. Returns the queue with the group ahead of everything that
	 * arrived after it, or `undefined` when it already is.
	 */
	arrange(queue: readonly AgentMessage[], group: readonly AgentMessage[], place: number): AgentMessage[] | undefined {
		for (const message of group) this.#places.set(message, place);
		const own = new Set(group);
		const others = queue.filter(message => !own.has(message));
		// A message without a place was queued since this submission arrived: `take` numbered the rest.
		const index = others.findIndex(message => (this.#places.get(message) ?? Infinity) > place);
		return index === -1 ? undefined : [...others.slice(0, index), ...group, ...others.slice(index)];
	}
}
