import type { DeliveryMode, MailEnvelope, MailMessageDetails } from "./types.ts";

export const MAIL_CUSTOM_TYPE = "multiagent:mail";

export interface MailSendOptions {
	triggerTurn: boolean;
	deliverAs?: "steer" | "followUp";
}

export interface MailDeliveryPayload {
	message: {
		customType: typeof MAIL_CUSTOM_TYPE;
		content: string;
		display: true;
		details: MailMessageDetails;
	};
	options: MailSendOptions;
}

export interface MailDeliveryContext {
	/** Whether the recipient session currently has an active agent run. */
	isRecipientStreaming?: boolean;
	/**
	 * Whether the recipient is in the post-handler tail of `agent_before_settle`,
	 * where Pi's native followUp queue guarantees continuation via `hasQueuedMessages()`.
	 */
	isRecipientBeforeSettle?: boolean;
}

export interface BoundaryMailCheckContext {
	canContinue: boolean;
	contextMessages: ReadonlyArray<{
		role?: string;
		customType?: string;
		details?: unknown;
	}>;
	pendingMessages: ReadonlyArray<{
		role?: string;
		customType?: string;
		details?: unknown;
	}>;
}

export function formatMailForPrompt(envelope: MailEnvelope): string {
	const headerParts = [
		`[Agent Mail id=${envelope.id}]`,
		`from=${envelope.from}${envelope.fromHuman ? " (human)" : ""}`,
		`to=${envelope.broadcast ? "*" : envelope.to.join(",")}`,
		`delivery=${envelope.effectiveDelivery}`,
	];
	if (envelope.replyTo) headerParts.push(`replyTo=${envelope.replyTo}`);
	if (envelope.downgradedReason) headerParts.push(`note="${envelope.downgradedReason}"`);
	const humanHint = envelope.fromHuman
		? `\n[Direct message from the human user — reply via agent_send(to="main", replyTo="${envelope.id}") or answer directly; your response will be displayed to the user without waking main.]`
		: "";
	return `${headerParts.join(" ")}${humanHint}\n\n${envelope.content}`;
}

export function buildMailDeliveryPayload(
	envelope: MailEnvelope,
	effectiveDelivery: DeliveryMode,
	triggerTurn: boolean,
	context: MailDeliveryContext = {},
): MailDeliveryPayload {
	const details: MailMessageDetails = {
		envelopeId: envelope.id,
		from: envelope.from,
		to: envelope.to,
		broadcast: envelope.broadcast,
		delivery: envelope.delivery,
		effectiveDelivery,
		replyTo: envelope.replyTo,
		timestamp: envelope.timestamp,
		downgradedReason: envelope.downgradedReason,
	};

	const message = {
		customType: MAIL_CUSTOM_TYPE,
		content: formatMailForPrompt(envelope),
		display: true as const,
		details,
	};

	// Never map mail to deliverAs: "nextTurn" (which hides it until a future _startRun()).
	// When a recipient is already inside an active run (except the narrow post-before_settle
	// tail), route waking mail through { triggerTurn: false } as well so Pi buffers it in
	// _pendingCustomMessages and flushes all arrived mail together at turn_end:
	// - mid-run turns see followUp/steer on the very next turn instead of waiting 15+ minutes
	//   for the entire run to finish and replaying stale messages one-at-a-time;
	// - if the turn was about to end without tool calls, turn_end / agent_before_settle
	//   requests a single continuation turn covering every newly arrived waking message.
	const passiveDelivery =
		effectiveDelivery === "inbox" ||
		!triggerTurn ||
		(context.isRecipientStreaming === true && context.isRecipientBeforeSettle !== true);

	const options: MailSendOptions = passiveDelivery
		? { triggerTurn: false }
		: { deliverAs: effectiveDelivery, triggerTurn: true };

	return { message, options };
}

function isUnreadWakeCustomMail(
	message: { role?: string; customType?: string; details?: unknown },
	isUnreadWakeMail: (envelopeId: string) => boolean,
): boolean {
	if (message.role !== "custom" || message.customType !== MAIL_CUSTOM_TYPE) return false;
	const details = message.details as MailMessageDetails | undefined;
	return typeof details?.envelopeId === "string" && isUnreadWakeMail(details.envelopeId);
}

/**
 * Determine whether a boundary (`turn_end` or `agent_before_settle`) should request a
 * continuation turn because unread waking mail (followUp / steer) arrived after the last
 * assistant response and is ready to be seen on the next provider request.
 */
export function hasPendingWakeMailInBoundary(
	boundary: BoundaryMailCheckContext,
	isUnreadWakeMail: (envelopeId: string) => boolean,
): boolean {
	if (!boundary.canContinue) return false;
	for (const message of boundary.pendingMessages) {
		if (isUnreadWakeCustomMail(message, isUnreadWakeMail)) return true;
	}
	for (let i = boundary.contextMessages.length - 1; i >= 0; i--) {
		const message = boundary.contextMessages[i]!;
		if (message.role === "assistant") break;
		if (isUnreadWakeCustomMail(message, isUnreadWakeMail)) return true;
	}
	return false;
}
