import { assistantReply, type AssistantTurn } from "./assistant.js";
import * as store from "./store.js";
import { redactForModel } from "../../ai/redact.js";
import {
  applyKnowledge,
  collectFromCustomer,
  isBareHumanRequest,
  nextCollectionPrompt,
  readyForStandardEscalation,
  redactSupportText,
  requiredMissing,
  verifiedGuidance,
  withHandoverReason,
  type TriageState,
} from "./triage.js";

export interface SupportTurnResult {
  reply: string | null;
  degraded: boolean;
  escalationCreated: boolean;
  session: store.ChatSession;
  triage: TriageState;
}

async function persistAssistant(sessionId: number, reply: string, clientToken?: string): Promise<string | null> {
  if (!reply.trim()) return null;
  try {
    const persisted = await store.appendMessage({
      sessionId,
      author: "assistant",
      text: reply,
      authorName: "PulsePay Support",
      clientToken: clientToken ?? null,
    });
    return persisted.message.text;
  } catch (error) {
    if (error instanceof store.ChatStateError && error.code === "INVALID_CHAT_STATE") return null;
    throw error;
  }
}

async function updateTriageWhile(
  sessionId: number,
  statuses: readonly store.SessionStatus[],
  update: (current: TriageState) => TriageState,
): Promise<TriageState | null> {
  try {
    return await store.updateTriage(sessionId, update, statuses);
  } catch (error) {
    if (error instanceof store.ChatStateError && error.code === "INVALID_CHAT_STATE") return null;
    throw error;
  }
}

function lowerFirst(text: string): string {
  return text ? text[0]!.toLowerCase() + text.slice(1) : text;
}

function collectionReply(state: TriageState): string {
  const guidance = verifiedGuidance(state);
  const prompt = nextCollectionPrompt(state);
  if (guidance) return `${guidance}\n\n${prompt}`;
  // Asked for a person: say so plainly, then gather what the team needs (name, email and account
  // number come from the signed-in account, so they are never asked for).
  if (state.humanRequested) {
    return `Of course. I'll pass you to someone on our support team. Fill in the short form below and they'll pick it up from there.\n\nIf you'd rather tell me here: ${lowerFirst(prompt)}`;
  }
  if (state.noVerifiedKnowledge) {
    // Never mention internal tooling to a customer; just keep helping.
    return `Sorry about that. Let me get the details so the right person can sort it out.\n\n${prompt}`;
  }
  return prompt;
}

function knowledgeFirstReply(outcome: Awaited<ReturnType<typeof assistantReply>>, state: TriageState): string {
  const guidance = verifiedGuidance(state);
  if (!guidance) return outcome.reply;
  const normalisedGuidance = guidance.replace(/\s+/g, " ").trim().toLowerCase();
  const normalisedReply = outcome.reply.replace(/\s+/g, " ").trim().toLowerCase();
  return normalisedReply.includes(normalisedGuidance) ? outcome.reply : guidance;
}

/**
 * The single collection/escalation workflow used by both installed clients and the session API.
 * Model output can recommend a handover, but persisted server-side policy decides whether one occurs.
 */
export async function processSupportTurn(params: {
  sessionId: number;
  user: any;
  message: string;
  history: AssistantTurn[];
  responseClientToken?: string;
}): Promise<SupportTurnResult> {
  let session = await store.sessionById(params.sessionId);
  if (!session) throw new store.ChatStateError("CHAT_NOT_FOUND", "Unknown conversation.");
  if (session.status === "HUMAN_ACTIVE" || session.status === "RESOLVED") {
    return { reply: null, degraded: false, escalationCreated: false, session, triage: session.triageState };
  }

  const collected = await updateTriageWhile(
    params.sessionId,
    ["AI_ACTIVE", "ESCALATION_PENDING"],
    (current) => collectFromCustomer(current, params.message),
  );
  if (!collected) {
    session = (await store.sessionById(params.sessionId))!;
    return { reply: null, degraded: false, escalationCreated: false, session, triage: session.triageState };
  }
  let triage = collected;
  // Re-read after the locked collection update. A concurrent urgent turn may have queued the
  // session, and explicit staff takeover is an absolute boundary: never invoke AI beyond it.
  session = (await store.sessionById(params.sessionId))!;
  if (session.status === "HUMAN_ACTIVE" || session.status === "RESOLVED") {
    return { reply: null, degraded: false, escalationCreated: false, session, triage: session.triageState };
  }

  // Security/fraud policy is independent of model availability and skips ordinary collection gates.
  if (triage.urgent) {
    if (session.status === "AI_ACTIVE") {
      const reply = "I've passed this straight to our support team as an urgent security case, so someone will be with you shortly. Please don't share your PIN, OTP, password, CVV or full card number here.";
      const dossier = await store.createEscalation(params.sessionId, reply, params.responseClientToken);
      session = dossier?.session ?? (await store.sessionById(params.sessionId))!;
      return {
        reply: dossier?.created ? reply : null,
        degraded: false,
        escalationCreated: dossier?.created ?? false,
        session,
        triage,
      };
    }

    // While urgent work is waiting, continue collecting only what is still missing. The dossier is
    // refreshed from the same minimised state. Explicit takeover stops this path before any reply.
    await store.refreshPendingEscalation(params.sessionId);
    const missing = requiredMissing(triage);
    const reply = missing.length ? nextCollectionPrompt(triage) : null;
    const persistedReply = reply ? await persistAssistant(params.sessionId, reply, params.responseClientToken) : null;
    session = (await store.sessionById(params.sessionId))!;
    return { reply: persistedReply, degraded: false, escalationCreated: false, session, triage };
  }

  if (session.status === "ESCALATION_PENDING") {
    return { reply: null, degraded: false, escalationCreated: false, session, triage };
  }

  const bareHumanRequest = isBareHumanRequest(params.message);
  // The agent sees the customer's numbers; the language model does not need long ones.
  const modelSafeMessage = redactForModel(redactSupportText(params.message)).text;
  const outcome = bareHumanRequest
    ? null
    : await assistantReply({ user: params.user, message: modelSafeMessage, history: params.history });

  if (outcome) {
    const updated = await updateTriageWhile(params.sessionId, ["AI_ACTIVE"], (current) => {
      let next = applyKnowledge(current, outcome.verifiedKnowledge ?? []);
      if (outcome.handover) next = withHandoverReason(next, "Assistant recommended professional review after verified triage");
      return next;
    });
    if (!updated) {
      session = (await store.sessionById(params.sessionId))!;
      return { reply: null, degraded: false, escalationCreated: false, session, triage: session.triageState };
    }
    triage = updated;
  }

  const recommendation = outcome?.handover === true;
  const collectingForHuman = triage.humanRequested;
  const shouldEscalate = session.status === "AI_ACTIVE"
    && !bareHumanRequest
    && readyForStandardEscalation(triage)
    && (collectingForHuman || recommendation);

  let reply: string;
  let degraded = outcome?.degraded ?? false;
  if (bareHumanRequest) {
    // Recognise the request deterministically but never transfer on the bare request itself, even
    // when earlier transcript turns already supplied the minimum dossier.
    reply = collectionReply(triage);
    degraded = false;
  } else if ((collectingForHuman || recommendation) && !readyForStandardEscalation(triage)) {
    // This overrides even a trailing [HANDOVER]. A bare request or unjustified model sentinel never
    // reaches the queue before the persisted minimum dossier exists.
    reply = collectionReply(triage);
    degraded = false;
  } else if (shouldEscalate) {
    const withReason = await updateTriageWhile(params.sessionId, ["AI_ACTIVE"], (current) => withHandoverReason(
      current,
      current.handoverReason ?? (current.humanRequested
        ? "Customer requested professional review after triage collection"
        : "Assistant recommended professional review after triage collection"),
    ));
    if (!withReason) {
      session = (await store.sessionById(params.sessionId))!;
      return { reply: null, degraded: false, escalationCreated: false, session, triage: session.triageState };
    }
    triage = withReason;
    reply = collectingForHuman
      ? "Thanks, that's everything I need. I've passed this to our support team and someone will reply here shortly."
      : (outcome?.reply || "I've passed this to our support team and someone will reply here shortly.");
    degraded = false;
  } else {
    reply = outcome ? knowledgeFirstReply(outcome, triage) : collectionReply(triage);
  }

  let replyPersisted = false;
  let escalationCreated = false;
  if (shouldEscalate && !degraded) {
    // Final assistant acknowledgement and the validated dossier commit under one session lock. A
    // concurrent ready turn sees the existing escalation and cannot append a second final reply.
    const dossier = await store.createEscalation(params.sessionId, reply, params.responseClientToken);
    replyPersisted = dossier?.created ?? false;
    escalationCreated = dossier?.created ?? false;
    session = dossier?.session ?? (await store.sessionById(params.sessionId))!;
  } else {
    const persistedReply = !degraded
      ? await persistAssistant(params.sessionId, reply, params.responseClientToken)
      : null;
    replyPersisted = persistedReply !== null;
    if (persistedReply !== null) reply = persistedReply;
    session = (await store.sessionById(params.sessionId))!;
  }

  return {
    reply: replyPersisted ? reply : null,
    degraded,
    escalationCreated,
    session,
    triage,
  };
}
