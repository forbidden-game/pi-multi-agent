import type { MailEnvelope } from "./types.ts";

interface AutoWake {
	hopCount: number;
	/** All branches of one automatic wake chain share a single warning. */
	chain: { warned: boolean };
}

/** Per-session wake context. Enqueue order need not match processing order (steer vs followUp). */
export class WakeTracker {
	private current?: AutoWake;
	private processed = new WeakMap<MailEnvelope, AutoWake>();
	private readonly pending = new Map<string, { envelope: MailEnvelope; wake?: AutoWake }>();

	get hasPending(): boolean {
		return this.pending.size > 0;
	}

	next(replyTo?: MailEnvelope): AutoWake {
		// Only a wake actually processed by this recipient can be an explicit parent.
		const parent = (replyTo && this.processed.get(replyTo)) ?? this.current;
		return {
			hopCount: (parent?.hopCount ?? 0) + 1,
			chain: parent?.chain ?? { warned: false },
		};
	}

	queue(envelope: MailEnvelope, wake?: AutoWake): void {
		this.pending.set(envelope.id, { envelope, wake });
	}

	start(id: string): MailEnvelope | undefined {
		const entry = this.pending.get(id);
		if (!entry) return undefined;
		this.pending.delete(id);
		if (entry.envelope.fromHuman) this.reset();
		this.current = entry.wake;
		if (entry.wake) this.processed.set(entry.envelope, entry.wake);
		return entry.envelope;
	}

	cancel(id: string): void {
		this.pending.delete(id);
	}

	settle(): void {
		// The next run shouldn't implicitly inherit a finished task. Explicit replies
		// can still refer to processed mail until a human resets the chain.
		this.current = undefined;
		this.pending.clear();
	}

	reset(): void {
		this.current = undefined;
		this.processed = new WeakMap();
		// A queued message can still arrive, but cannot resurrect a pre-input chain.
		for (const entry of this.pending.values()) entry.wake = undefined;
	}
}
