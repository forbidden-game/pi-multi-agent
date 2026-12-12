import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { MultiAgentHub, normalizeAgentId } from "../src/hub.ts";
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
});
