/**
 * Tools an extension registers after startup, applied to the live session together.
 *
 * Applying a roster costs work proportional to its size (partitioning, the tool signature, the
 * prompt). ChatGPT's connectors register several hundred tools in one loop, and a roster applied
 * after each of them kept the event loop busy long enough for an RPC host to give up on the agent.
 * New tools registered in a row therefore share one roster change. A registration that replaces a tool
 * is applied by itself, in its place: what it changes (a built-in's presentation, the tool it takes
 * over from) decides how the ones around it are presented.
 *
 * Each registration still succeeds or fails on its own, as soon as its own result is known: when the
 * shared change fails, everything is undone and the registrations are retried in halves, so one
 * unusable tool costs only itself.
 */
import { normalizeToolNames } from "../tools/builtin-names";

/** The roster registrations applied together build, each on the result of those before it. */
export interface LateToolStage {
	readonly enabled: readonly string[];
	readonly mounted: readonly string[];
	/** Presents this roster when the registrations are applied. */
	present(enabled: readonly string[], mounted: readonly string[]): void;
	/** Proposes a head refresh once the registrations are applied. */
	refreshHead(): void;
	/** Restores what the registration changed, if it does not apply. */
	onUndo(undo: () => void): void;
}

/** Puts one tool in the registry and stages its presentation. */
export type LateToolInstall = (stage: LateToolStage) => void;

export interface LateToolHost {
	getEnabledToolNames(): string[];
	getMountedToolCommandNames(): string[];
	setActiveToolPresentation(toolNames: string[], mountedToolNames: string[], signal?: AbortSignal): Promise<void>;
	proposeHeadRefresh(): Promise<void>;
}

export interface LateToolEntry {
	/** Whether a tool of this name is registered by now. */
	replaces(): boolean;
	readonly install: LateToolInstall;
	readonly signal: AbortSignal;
	/** Reports the registration's own result, once. */
	settle(failure?: { readonly error: unknown }): void;
}

class Stage implements LateToolStage {
	enabled: readonly string[];
	mounted: readonly string[];
	presents = false;
	refreshes = false;
	#undo: Array<() => void> = [];

	constructor(host: LateToolHost) {
		this.enabled = host.getEnabledToolNames();
		this.mounted = host.getMountedToolCommandNames();
	}

	/** Normalized as a live presentation is, so the next registration sees the names it would there. */
	present(enabled: readonly string[], mounted: readonly string[]): void {
		this.enabled = normalizeToolNames(enabled);
		this.mounted = normalizeToolNames(mounted);
		this.presents = true;
	}

	refreshHead(): void {
		this.refreshes = true;
	}

	onUndo(undo: () => void): void {
		this.#undo.push(undo);
	}

	/** Runs the registration's install; one that throws leaves the stage as it found it. */
	add(entry: LateToolEntry): void {
		const { enabled, mounted, presents, refreshes } = this;
		const kept = this.#undo.length;
		try {
			entry.install(this);
		} catch (error) {
			this.undo(kept);
			Object.assign(this, { enabled, mounted, presents, refreshes });
			throw error;
		}
	}

	undo(keep = 0): void {
		while (this.#undo.length > keep) this.#undo.pop()?.();
	}
}

/** Applies `entries` in order, new tools in a row as one roster change, and settles each. */
export async function applyLateTools(entries: readonly LateToolEntry[], host: LateToolHost): Promise<void> {
	for (let next = 0; next < entries.length;) {
		const stage = new Stage(host);
		const staged: LateToolEntry[] = [];
		for (let alone = false; next < entries.length && !alone;) {
			const entry = entries[next]!;
			alone = entry.replaces();
			// The tools staged so far go first.
			if (alone && staged.length > 0) break;
			next += 1;
			try {
				entry.signal.throwIfAborted();
				stage.add(entry);
				staged.push(entry);
			} catch (error) {
				entry.settle({ error });
			}
		}
		if (staged.length > 0) await applyStage(stage, staged, host);
	}
}

async function applyStage(stage: Stage, staged: readonly LateToolEntry[], host: LateToolHost): Promise<void> {
	if (stage.presents) {
		const signals = [...new Set(staged.map(entry => entry.signal))];
		try {
			await host.setActiveToolPresentation(
				[...stage.enabled],
				[...stage.mounted],
				signals.length === 1 ? signals[0] : AbortSignal.any(signals),
			);
		} catch (error) {
			stage.undo();
			await retryLateTools(staged, host, error);
			return;
		}
	}
	let failure: { error: unknown } | undefined;
	try {
		if (stage.refreshes) await host.proposeHeadRefresh();
	} catch (error) {
		// The tool is live by now, so it stays; only its new wording is missing from the prompt.
		failure = { error };
	}
	for (const entry of staged) entry.settle(failure);
}

/** After `entries` failed together with `error` and were undone: isolates what cannot be applied. */
async function retryLateTools(entries: readonly LateToolEntry[], host: LateToolHost, error: unknown): Promise<void> {
	if (entries.length === 1) {
		entries[0]!.settle({ error });
		return;
	}
	// Lets a deadline fire and the host be answered between attempts.
	await Bun.sleep(0);
	// An expired registration takes only itself out; the rest go again together.
	const live = entries.filter(entry => !entry.signal.aborted);
	if (live.length < entries.length) {
		for (const entry of entries) if (entry.signal.aborted) entry.settle({ error: entry.signal.reason });
		await applyLateTools(live, host);
		return;
	}
	const half = Math.ceil(entries.length / 2);
	await applyLateTools(entries.slice(0, half), host);
	await applyLateTools(entries.slice(half), host);
}
