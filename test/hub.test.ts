import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MultiAgentHub, normalizeAgentId } from "../src/hub.ts";
import { buildMailDeliveryPayload, hasPendingWakeMailInBoundary, MAIL_CUSTOM_TYPE } from "../src/mail.ts";
import { type AgentHandle, type DeliveryMode, MAIN_AGENT_ID, type MailEnvelope } from "../src/types.ts";

interface MockHandleRecord {
	delivered: Array<{ envelope: MailEnvelope; effectiveDelivery: DeliveryMode; triggerTurn: boolean }>;
	aborted: number;
	disposed: number;
	handle: AgentHandle;
}

function createMockHandle(): MockHandleRecord {
	const rec: MockHandleRecord = {
		delivered: [],
		aborted: 0,
		disposed: 0,
		handle: {
			async deliverMail(envelope, effectiveDelivery, triggerTurn) {
				rec.delivered.push({ envelope, effectiveDelivery, triggerTurn });
			},
			async abort() {
				rec.aborted++;
			},
			async dispose() {
				rec.disposed++;
			},
		},
	};
	return rec;
}

describe("MultiAgentHub", () => {
	it("validates agent ids and rejects reserved names", () => {
		assert.equal(normalizeAgentId("worker-1"), "worker-1");
		assert.throws(() => normalizeAgentId("main"), /reserved/);
		assert.throws(() => normalizeAgentId("*"), /reserved/);
		assert.throws(() => normalizeAgentId("bad space"), /Invalid agent id/);
	});

	it("supports direct P2P messaging, broadcast inbox default, and hop storm downgrade", async () => {
		const paused: MailEnvelope[] = [];
		const hub = new MultiAgentHub({ maxAutoHops: 2 }, { onAutoWakePaused: (e) => paused.push(e) });

		const mainMock = createMockHandle();
		const aMock = createMockHandle();
		const bMock = createMockHandle();

		hub.registerMain({ cwd: "/repo" }, mainMock.handle);
		hub.registerAgent({ id: "a", role: "worker", cwd: "/repo", handle: aMock.handle });
		hub.registerAgent({ id: "b", role: "scout", cwd: "/repo", handle: bMock.handle });
		hub.updateStatus("a", "idle");
		hub.updateStatus("b", "idle");

		// Broadcast defaults to silent inbox (triggerTurn = false) and excludes sender.
		const bc = await hub.sendMail({ from: "a", to: "*", content: "starting work" });
		assert.deepEqual(bc.deliveredTo.sort(), ["b", MAIN_AGENT_ID].sort());
		assert.equal(bc.envelope.effectiveDelivery, "inbox");
		assert.equal(mainMock.delivered[0]!.triggerTurn, false);
		assert.equal(bMock.delivered[0]!.triggerTurn, false);

		// Direct P2P followUp wakes recipient (hop 1 -> hop 2 -> hop 3 downgraded to inbox).
		hub.resetAutoHops();
		const m1 = await hub.sendMail({ from: "a", to: "b", content: "ping 1" });
		assert.equal(m1.downgraded, false);
		assert.equal(bMock.delivered.at(-1)!.triggerTurn, true);

		const m2 = await hub.sendMail({ from: "b", to: "a", content: "pong 2" });
		assert.equal(m2.downgraded, false);
		assert.equal(aMock.delivered.at(-1)!.triggerTurn, true);

		const m3 = await hub.sendMail({ from: "a", to: "b", content: "ping 3" });
		assert.equal(m3.downgraded, true);
		assert.equal(m3.envelope.effectiveDelivery, "inbox");
		assert.equal(bMock.delivered.at(-1)!.triggerTurn, false);
		assert.equal(paused.length, 1);

		// Human message resets hop counter.
		const hm = await hub.sendMail({ from: MAIN_AGENT_ID, to: "a", content: "continue", fromHuman: true });
		assert.equal(hm.downgraded, false);
		assert.equal(hm.envelope.hopCount, 0);
	});

	it("keeps progress mail out of the wake chain when main coordinates two workers", async () => {
		const hub = new MultiAgentHub();
		const main = createMockHandle();
		hub.registerMain({ cwd: "/repo" }, main.handle);
		for (const id of ["waves", "audit"]) {
			hub.registerAgent({ id, role: "worker", cwd: "/repo", handle: createMockHandle().handle });
		}

		const send = async (from: string, to: string, delivery: DeliveryMode) =>
			(await hub.sendMail({ from, to, content: "update", delivery })).envelope;

		// Replay the interleaved traffic that used to demote both completion notices.
		await send("waves", "main", "inbox");
		await send("audit", "main", "followUp");
		await send("main", "audit", "followUp");
		await send("main", "waves", "inbox");
		await send("audit", "main", "inbox");
		await send("main", "waves", "inbox");
		await send("waves", "main", "inbox");
		await send("audit", "main", "followUp");
		await send("waves", "main", "inbox");
		const task = await send("main", "waves", "followUp");
		const done = await send("waves", "main", "followUp");
		const extra = await send("waves", "main", "followUp");

		assert.deepEqual([task.hopCount, done.hopCount, extra.hopCount], [4, 5, 5]);
		assert.ok(main.delivered.slice(-2).every((m) => m.triggerTurn));
		assert.ok(hub.getMailHistory().filter((m) => m.delivery === "inbox").every((m) => m.hopCount === 0));
	});

	it("warns once per chain, keeps every downgraded message, and never propagates a silent hop", async () => {
		const paused: MailEnvelope[] = [];
		const hub = new MultiAgentHub({ maxAutoHops: 1 }, { onAutoWakePaused: (m) => paused.push(m) });
		const main = createMockHandle();
		hub.registerMain({ cwd: "/repo" }, main.handle);
		for (const id of ["a", "b"]) {
			hub.registerAgent({ id, role: "worker", cwd: "/repo", handle: createMockHandle().handle });
		}

		await hub.sendMail({ from: "main", to: "*", delivery: "steer", content: "go" });
		const blocked = await Promise.all([
			hub.sendMail({ from: "a", to: "main", content: "first" }),
			hub.sendMail({ from: "a", to: "main", delivery: "steer", content: "second" }),
			hub.sendMail({ from: "b", to: "main", content: "same broadcast chain" }),
		]);
		assert.equal(paused.length, 1);
		assert.ok(blocked.every((result) => result.downgraded && result.note && result.envelope.hopCount === 0));
		assert.ok(main.delivered.every((m) => !m.triggerTurn && m.effectiveDelivery === "inbox"));
		assert.deepEqual(hub.getUnreadMail("main"), blocked.map((result) => result.envelope));

		// Neither the demotions nor a passive broadcast replace the active wake.
		await hub.sendMail({ from: "main", to: "*", content: "FYI" });
		assert.equal((await hub.sendMail({ from: "a", to: "main", content: "again" })).downgraded, true);
		assert.equal(paused.length, 1);
		const fresh = await hub.sendMail({ from: "main", to: "a", content: "new task" });
		assert.equal(fresh.downgraded, false);
		await hub.sendMail({ from: "a", to: "main", content: "another chain" });
		assert.equal(paused.length, 2);

		hub.resetAutoHops();
		const afterReset = await hub.sendMail({ from: "a", to: "main", content: "resume", replyTo: fresh.envelope.id });
		assert.equal(afterReset.envelope.hopCount, 1);
		assert.equal(afterReset.downgraded, false);
	});

	it("uses the processed wake, not queued or failed mail, and follows explicit reply parents", async () => {
		const hub = new MultiAgentHub({ maxAutoHops: 2 });
		const worker = createMockHandle();
		hub.registerMain({ cwd: "/repo" }, createMockHandle().handle);
		hub.registerAgent({ id: "worker", role: "worker", cwd: "/repo", handle: worker.handle });
		hub.registerAgent({ id: "other", role: "worker", cwd: "/repo", handle: createMockHandle().handle });

		const original = await hub.sendMail({ from: "main", to: "worker", content: "first task" });
		await hub.sendMail({ from: "main", to: "other", content: "second task" });
		worker.handle.deliverMail = async () => "queued";
		const queued = await hub.sendMail({ from: "other", to: "worker", content: "queued follow-up" });
		const before = await hub.sendMail({ from: "worker", to: "main", content: "still on first" });
		assert.equal(before.envelope.hopCount, 2);
		assert.equal(before.downgraded, false);

		hub.startMail("worker", queued.envelope.id);
		const after = await hub.sendMail({ from: "worker", to: "other", content: "second" });
		assert.equal(after.downgraded, true);
		const explicit = await hub.sendMail({
			from: "worker", to: "main", content: "first", replyTo: original.envelope.id,
		});
		assert.equal(explicit.downgraded, false);
		assert.equal(explicit.envelope.hopCount, 2);

		hub.resetAutoHops("main");
		worker.handle.deliverMail = async () => {
			throw new Error("unavailable");
		};
		await assert.rejects(hub.sendMail({ from: "main", to: "worker", content: "lost" }), /unavailable/);
		assert.equal((await hub.sendMail({ from: "worker", to: "other", content: "retry" })).downgraded, true);

		hub.updateStatus("worker", "idle");
		const independent = await hub.sendMail({ from: "worker", to: "other", content: "new run" });
		assert.equal(independent.envelope.hopCount, 1);
	});

	it("detects wait cycles (deadlock) and resolves reply waits cleanly", async () => {
		const hub = new MultiAgentHub();
		hub.registerMain({ cwd: "/repo" }, createMockHandle().handle);
		hub.registerAgent({ id: "a", role: "worker", cwd: "/repo", handle: createMockHandle().handle });
		hub.registerAgent({ id: "b", role: "worker", cwd: "/repo", handle: createMockHandle().handle });
		hub.updateStatus("a", "running");
		hub.updateStatus("b", "running");

		// A starts waiting on B
		const waitA = hub.waitFor("a", { agentIds: ["b"], timeoutMs: 2_000 });
		assert.equal(hub.getSnapshot("a")?.status, "waiting");

		// B tries to wait on A -> immediate deadlock rejection
		const deadlockRes = await hub.waitFor("b", { agentIds: ["a"], timeoutMs: 2_000 });
		assert.equal(deadlockRes.satisfied, false);
		assert.equal(deadlockRes.reason, "deadlock");
		assert.match(deadlockRes.message ?? "", /b -> a -> b/);

		// Settle B -> A unblocks
		hub.updateStatus("b", "idle");
		const settledA = await waitA;
		assert.equal(settledA.satisfied, true);
		assert.equal(settledA.reason, "settled");
		assert.equal(hub.getSnapshot("a")?.status, "running");

		// Reply wait unblocks when matching replyTo arrives
		const q = await hub.sendMail({ from: "a", to: "b", content: "what port?" });
		const waitReply = hub.waitFor("a", { agentIds: ["b"], replyTo: q.envelope.id, timeoutMs: 2_000 });
		await hub.sendMail({ from: "b", to: "a", content: "port 8080", replyTo: q.envelope.id });
		const replyRes = await waitReply;
		assert.equal(replyRes.satisfied, true);
		assert.equal(replyRes.reason, "reply");
		assert.equal(replyRes.replies[0]?.content, "port 8080");
	});

	it("enforces idle TTL, error TTL, unread/waiter protection, and LRU capacity eviction", async () => {
		const hub = new MultiAgentHub({
			maxActiveAgents: 2,
			idleTtlMs: 10_000,
			errorTtlMs: 5_000,
		});
		const mainMock = createMockHandle();
		const m1 = createMockHandle();
		const m2 = createMockHandle();
		const m3 = createMockHandle();

		hub.registerMain({ cwd: "/repo" }, mainMock.handle);
		hub.registerAgent({ id: "a1", role: "worker", cwd: "/repo", handle: m1.handle });
		hub.registerAgent({ id: "a2", role: "worker", cwd: "/repo", handle: m2.handle });

		hub.updateStatus("a1", "idle");
		hub.updateStatus("a2", "idle");

		// Deliver an unread inbox message to a1 -> protects a1 from idle TTL reaper.
		await hub.sendMail({ from: MAIN_AGENT_ID, to: "a1", content: "fyi", delivery: "inbox" });

		const future = Date.now() + 20_000;
		const reaped = await hub.sweepReaper(future);
		assert.deepEqual(reaped, ["a2"]);
		assert.equal(hub.getSnapshot("a2")?.status, "released");
		assert.equal(hub.getSnapshot("a2")?.releaseReason, "idle-timeout");
		assert.equal(m2.disposed, 1);
		assert.equal(hub.getSnapshot("a1")?.status, "idle");

		// Re-fill capacity to 2 with a3, mark a1 inbox read, then spawn a4 -> LRU evicts a1 (oldest).
		hub.markInboxRead("a1");
		hub.registerAgent({ id: "a3", role: "worker", cwd: "/repo", handle: m3.handle });
		hub.updateStatus("a3", "running");

		const prep = await hub.prepareForSpawn("a4");
		assert.equal(prep.id, "a4");
		assert.equal(prep.evictedId, "a1");
		assert.equal(hub.getSnapshot("a1")?.status, "released");
		assert.equal(hub.getSnapshot("a1")?.releaseReason, "lru-evicted");
		assert.equal(m1.disposed, 1);

		// Error TTL reaps errored agents after errorTtlMs.
		hub.updateStatus("a3", "error", { lastError: "boom" });
		const reapedErr = await hub.sweepReaper(Date.now() + 6_000);
		assert.deepEqual(reapedErr, ["a3"]);
		assert.equal(hub.getSnapshot("a3")?.releaseReason, "error-timeout");
	});

	it("keeps direct human @agent replies non-waking on main and falls back to plain output when agent_send is skipped", async () => {
		const fallbacks: Array<{ id: string; text: string }> = [];
		const hub = new MultiAgentHub(
			{},
			{
				onDirectHumanFallbackReply: (id, text) => fallbacks.push({ id, text }),
			},
		);
		const mainMock = createMockHandle();
		const alphaMock = createMockHandle();

		hub.registerMain({ cwd: "/repo" }, mainMock.handle);
		hub.registerAgent({ id: "alpha", role: "scout", cwd: "/repo", handle: alphaMock.handle });
		hub.updateStatus("alpha", "idle");

		// 1) Human sends @alpha directly -> alpha replies via agent_send(followUp) -> does NOT wake main!
		const hm1 = await hub.sendMail({
			from: MAIN_AGENT_ID,
			to: "alpha",
			content: "hello alpha",
			delivery: "followUp",
			fromHuman: true,
		});
		hub.updateStatus("alpha", "running");
		const reply1 = await hub.sendMail({
			from: "alpha",
			to: MAIN_AGENT_ID,
			content: "hi human!",
			delivery: "followUp",
			replyTo: hm1.envelope.id,
		});
		assert.equal(reply1.envelope.directHumanReply, true);
		assert.equal(reply1.envelope.hopCount, 0);
		assert.equal(mainMock.delivered.at(-1)!.triggerTurn, false);
		assert.equal(hub.getSnapshot(MAIN_AGENT_ID)?.unreadCount, 0);
		hub.updateStatus("alpha", "idle", { lastOutput: "hi human!" });
		assert.equal(fallbacks.length, 0, "should not duplicate fallback when agent_send was used");

		// 2) Human sends @alpha -> alpha settles with plain text (no agent_send) -> fallback fires!
		await hub.sendMail({
			from: MAIN_AGENT_ID,
			to: "alpha",
			content: "count files",
			delivery: "followUp",
			fromHuman: true,
		});
		hub.updateStatus("alpha", "running");
		hub.updateStatus("alpha", "idle", { lastOutput: "There are 8 files." });
		assert.deepEqual(fallbacks, [{ id: "alpha", text: "There are 8 files." }]);

		// 3) Main LLM (non-human) wakes alpha -> alpha's followUp DOES wake main normally.
		await hub.sendMail({
			from: MAIN_AGENT_ID,
			to: "alpha",
			content: "do delegated task",
			delivery: "followUp",
		});
		hub.updateStatus("alpha", "running");
		const normalReply = await hub.sendMail({
			from: "alpha",
			to: MAIN_AGENT_ID,
			content: "task complete",
			delivery: "followUp",
		});
		assert.equal(normalReply.envelope.directHumanReply, undefined);
		assert.equal(mainMock.delivered.at(-1)!.triggerTurn, true);
	});

	it("marks only specific envelope ids read via markMailRead while preserving newer unread mail", async () => {
		const hub = new MultiAgentHub();
		hub.registerMain({ cwd: "/repo" }, createMockHandle().handle);
		hub.registerAgent({ id: "worker", role: "worker", cwd: "/repo", handle: createMockHandle().handle });

		const m1 = await hub.sendMail({ from: "worker", to: MAIN_AGENT_ID, content: "p1", delivery: "inbox" });
		const m2 = await hub.sendMail({ from: "worker", to: MAIN_AGENT_ID, content: "p2", delivery: "inbox" });
		const m3 = await hub.sendMail({ from: "worker", to: MAIN_AGENT_ID, content: "p3", delivery: "inbox" });

		assert.equal(hub.hasUnreadMail(MAIN_AGENT_ID), true);
		assert.equal(hub.getSnapshot(MAIN_AGENT_ID)?.unreadCount, 3);

		let changes = 0;
		const unsub = hub.subscribe(() => changes++);
		try {
			const readFirstTwo = hub.markMailRead(MAIN_AGENT_ID, [m1.envelope.id, m2.envelope.id]);
			assert.deepEqual(readFirstTwo.map((m) => m.id), [m1.envelope.id, m2.envelope.id]);
			assert.equal(changes, 1);
			assert.deepEqual(m1.envelope.readBy, [MAIN_AGENT_ID]);
			assert.deepEqual(m2.envelope.readBy, [MAIN_AGENT_ID]);
			assert.deepEqual(m3.envelope.readBy, []);
			assert.deepEqual(hub.getUnreadMail(MAIN_AGENT_ID).map((m) => m.id), [m3.envelope.id]);
			assert.equal(hub.hasUnreadMail(MAIN_AGENT_ID), true);

			// Re-marking already-read or unknown ids is a no-op.
			assert.deepEqual(hub.markMailRead(MAIN_AGENT_ID, [m1.envelope.id, "missing"]), []);
			assert.equal(changes, 1);

			const readLast = hub.markMailRead(MAIN_AGENT_ID, [m3.envelope.id]);
			assert.deepEqual(readLast.map((m) => m.id), [m3.envelope.id]);
			assert.equal(hub.hasUnreadMail(MAIN_AGENT_ID), false);
			assert.equal(hub.getSnapshot(MAIN_AGENT_ID)?.unreadCount, 0);
		} finally {
			unsub();
		}
	});

	it("maps inbox mail to triggerTurn:false without deliverAs:nextTurn while preserving followUp and steer", () => {
		const baseEnvelope: MailEnvelope = {
			id: "m-1-abcd",
			from: "admin",
			to: [MAIN_AGENT_ID],
			broadcast: false,
			content: "status update",
			delivery: "inbox",
			effectiveDelivery: "inbox",
			hopCount: 0,
			timestamp: 1_700_000_000_000,
			readBy: [],
		};

		const inbox = buildMailDeliveryPayload(baseEnvelope, "inbox", false);
		assert.equal(inbox.message.customType, MAIL_CUSTOM_TYPE);
		assert.equal(inbox.message.display, true);
		assert.deepEqual(inbox.options, { triggerTurn: false });
		assert.equal(Object.hasOwn(inbox.options, "deliverAs"), false);

		const downgraded = buildMailDeliveryPayload(
			{ ...baseEnvelope, delivery: "followUp", downgradedReason: "hop limit" },
			"inbox",
			false,
		);
		assert.deepEqual(downgraded.options, { triggerTurn: false });
		assert.equal(downgraded.message.details.downgradedReason, "hop limit");

		const followUp = buildMailDeliveryPayload(
			{ ...baseEnvelope, delivery: "followUp", effectiveDelivery: "followUp" },
			"followUp",
			true,
		);
		assert.deepEqual(followUp.options, { deliverAs: "followUp", triggerTurn: true });

		const steer = buildMailDeliveryPayload(
			{ ...baseEnvelope, delivery: "steer", effectiveDelivery: "steer" },
			"steer",
			true,
		);
		assert.deepEqual(steer.options, { deliverAs: "steer", triggerTurn: true });

		// While the recipient is actively streaming, waking mail uses { triggerTurn: false }
		// so Pi flushes all arrived mail together at turn_end instead of trapping them in
		// the run-end followUp queue.
		const streamingFollowUp = buildMailDeliveryPayload(
			{ ...baseEnvelope, delivery: "followUp", effectiveDelivery: "followUp" },
			"followUp",
			true,
			{ isRecipientStreaming: true },
		);
		assert.deepEqual(streamingFollowUp.options, { triggerTurn: false });

		const streamingSteer = buildMailDeliveryPayload(
			{ ...baseEnvelope, delivery: "steer", effectiveDelivery: "steer" },
			"steer",
			true,
			{ isRecipientStreaming: true },
		);
		assert.deepEqual(streamingSteer.options, { triggerTurn: false });

		// During the post-handler tail of agent_before_settle, waking mail falls back to
		// Pi's native queue so hasQueuedMessages() guarantees continuation.
		const beforeSettleFollowUp = buildMailDeliveryPayload(
			{ ...baseEnvelope, delivery: "followUp", effectiveDelivery: "followUp" },
			"followUp",
			true,
			{ isRecipientStreaming: true, isRecipientBeforeSettle: true },
		);
		assert.deepEqual(beforeSettleFollowUp.options, { deliverAs: "followUp", triggerTurn: true });

		// Inbox remains silent even during agent_before_settle.
		const beforeSettleInbox = buildMailDeliveryPayload(baseEnvelope, "inbox", false, {
			isRecipientStreaming: true,
			isRecipientBeforeSettle: true,
		});
		assert.deepEqual(beforeSettleInbox.options, { triggerTurn: false });
	});

	it("detects unread waking mail in boundary previews without looping on already-answered mail", () => {
		const unreadWakes = new Set(["m-wake-1"]);
		const isUnreadWake = (id: string) => unreadWakes.has(id);
		const mailMsg = (id: string) => ({
			role: "custom",
			customType: MAIL_CUSTOM_TYPE,
			details: { envelopeId: id },
		});

		// Pending waking mail triggers continuation when boundary allows it.
		assert.equal(
			hasPendingWakeMailInBoundary(
				{ canContinue: true, contextMessages: [{ role: "assistant" }], pendingMessages: [mailMsg("m-wake-1")] },
				isUnreadWake,
			),
			true,
		);

		// Pending inbox mail alone does NOT trigger continuation.
		assert.equal(
			hasPendingWakeMailInBoundary(
				{ canContinue: true, contextMessages: [{ role: "assistant" }], pendingMessages: [mailMsg("m-inbox-1")] },
				isUnreadWake,
			),
			false,
		);

		// Already-flushed unread waking mail after the last assistant message triggers continuation.
		assert.equal(
			hasPendingWakeMailInBoundary(
				{ canContinue: true, contextMessages: [{ role: "assistant" }, mailMsg("m-wake-1")], pendingMessages: [] },
				isUnreadWake,
			),
			true,
		);

		// Waking mail BEFORE the last assistant message never re-triggers continuation.
		assert.equal(
			hasPendingWakeMailInBoundary(
				{ canContinue: true, contextMessages: [mailMsg("m-wake-1"), { role: "assistant" }], pendingMessages: [] },
				isUnreadWake,
			),
			false,
		);

		// Never request continuation when Pi says the boundary cannot continue.
		assert.equal(
			hasPendingWakeMailInBoundary(
				{ canContinue: false, contextMessages: [], pendingMessages: [mailMsg("m-wake-1")] },
				isUnreadWake,
			),
			false,
		);
	});

	it("rolls back unread and unread-wake tracking when deliverMail throws", async () => {
		const hub = new MultiAgentHub();
		const failing = createMockHandle();
		failing.handle.deliverMail = async () => {
			throw new Error("boom");
		};
		hub.registerMain({ cwd: "/repo" }, createMockHandle().handle);
		hub.registerAgent({ id: "w", role: "worker", cwd: "/repo", handle: failing.handle });

		await assert.rejects(
			hub.sendMail({ from: MAIN_AGENT_ID, to: "w", content: "hi", delivery: "followUp" }),
			/boom/,
		);
		assert.equal(hub.hasUnreadMail("w"), false);
		assert.equal(hub.hasPendingWakes("w"), false);
		assert.equal(hub.getSnapshot("w")?.unreadCount, 0);
	});
});
