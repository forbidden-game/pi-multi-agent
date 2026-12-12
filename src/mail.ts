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

	// Never map silent inbox mail to deliverAs: "nextTurn": Pi holds "nextTurn" messages in
	// _pendingNextTurnMessages until a future _startRun(), hiding them from the TUI and from
	// follow-up turns in the active run, then dumping stale cards after the next user prompt.
	// Passing { triggerTurn: false } without deliverAs appends immediately when idle or flushes
	// at turn_end when streaming, without starting a turn.
	const options: MailSendOptions =
		effectiveDelivery === "inbox" || !triggerTurn
			? { triggerTurn: false }
			: { deliverAs: effectiveDelivery, triggerTurn: true };

	return { message, options };
}
