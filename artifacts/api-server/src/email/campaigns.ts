/**
 * The campaign send pipeline: create, fan out, deliver, count, complete.
 * ─────────────────────────────────────────────────────────────────────────────
 * ## It reuses the existing outbox rather than adding a second queue
 *
 * `email_outbox` already provides the claim (`FOR UPDATE SKIP LOCKED`), the attempt accounting, the
 * backoff and the dead-letter state (`abandoned`). A second queue for campaigns would mean two
 * schedulers competing for the same SES/Resend quota, two retry policies to keep in step, and two
 * places to get the suppression check right. HANDOVER.md is explicit that a second bulk email path
 * is how the outbox starvation bug gets reintroduced.
 *
 * So a campaign recipient becomes ONE outbox row carrying `campaign_send_id`, and the worker runs
 * the campaign-specific steps below when that column is set.
 *
 * ## Fan-out is one job per recipient, never one job that loops
 *
 * A single job iterating 8,000 recipients that dies at 3,000 leaves no record of where it stopped:
 * the campaign is half-sent and which half is unknown. One row per recipient means the queue itself
 * is the progress record, a failure is scoped to one person, and a re-run is safe because
 * `idx_email_sends_campaign_user` makes re-enqueueing a no-op.
 *
 * ## The four correctness claims, and where each is enforced
 *
 *   consent re-checked at delivery   `prepareCampaignDelivery` — NOT at fan-out. The audience was
 *                                    resolved earlier and somebody may have unsubscribed since.
 *                                    This is the point of the check, not a redundancy.
 *   counters cannot lose increments  `SET sent_count = sent_count + 1` in SQL. Never read-modify-write.
 *   completion fires exactly once    A conditional UPDATE claims it; the loser sees 0 rows.
 *   redelivery sends nothing twice   The `queued → sent` transition on `email_sends` is the claim.
 */
import { randomBytes } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { emailCampaigns, emailSends, emailEvents, users } from "@workspace/db";
import { db } from "../db.js";
import { broadcastEmailHtml } from "../email.js";
import { queueEmail } from "./outbox.js";
import { resolveEmailAudience, type ResolvedEmailAudience } from "./audience.js";
import { isSubscribedToCategory } from "./preferences.js";
import { suppressionFor } from "./suppression.js";
import { unsubscribeAddress } from "./broadcast.js";
import {
  applyMergeTags,
  usesMergeTags,
  PREVIEW_MERGE_VALUES,
  type MergeTagValues,
} from "./mergeTags.js";
import {
  EMAIL_CATEGORY_DESCRIPTIONS,
  EMAIL_CATEGORY_LABELS,
  isEmailCategory,
  isOptionalCategory,
  type EmailCategory,
} from "./categories.js";
import { emailConfig } from "./config.js";

/**
 * The outbox category campaign rows carry.
 *
 * Distinct from `admin_broadcast` so the two systems are separable in the queue diagnostics, and so
 * the worker can tell which unsubscribe treatment a row gets — the legacy broadcast gets a shared
 * `mailto:`, a campaign gets a per-recipient one-click token.
 */
export const CAMPAIGN_CATEGORY = "email_campaign";

export const CAMPAIGN_SUBJECT_MAX = 200;
export const CAMPAIGN_BODY_MAX = 20_000;
/**
 * 140 characters for the preheader.
 *
 * Mail clients show roughly 90–140 depending on the client and the device, and there is no way to
 * know which. The cap is set at the generous end so nothing useful is refused, and the composer shows
 * a counter so an operator can see they are past the point most clients will display.
 */
export const CAMPAIGN_PREHEADER_MAX = 140;

/**
 * Pacing, inherited from the broadcast module for the reason documented there: the outbox is one
 * FIFO queue drained 100 rows per 30s, so batches are stamped with increasing future timestamps and
 * the FIRST batch is offset by one full interval. Without the offset, a debit alert queued a second
 * after Send sorts behind 50 campaign rows.
 */
export const CAMPAIGN_BATCH_SIZE = 50;
export const CAMPAIGN_BATCH_INTERVAL_MS = 30_000;

export interface CampaignDraft {
  category: string;
  subject: string;
  /** The grey preview line a mail client shows beside the subject. Optional. */
  preheader?: string | null;
  body: string;
  /** NULL/undefined for a platform-wide send. Required when `scope` is 'tenant'. */
  workspaceId?: string | null;
  scope?: "platform" | "tenant";
  /**
   * Caller-supplied idempotency key.
   *
   * Derived from the composed content by the client so a double-clicked Send resubmits the same key
   * and returns the existing campaign. Absent means one is generated, which is correct for a
   * server-initiated send but gives the caller no protection.
   */
  idempotencyKey?: string;
}

export function validateCampaign(draft: CampaignDraft): string | null {
  const subject = draft.subject?.trim() ?? "";
  const body = draft.body?.trim() ?? "";

  if (!isEmailCategory(draft.category)) return `Unknown email category: ${draft.category}`;
  if (!subject) return "A subject is required.";
  if (subject.length > CAMPAIGN_SUBJECT_MAX) {
    return `The subject is ${subject.length} characters; the maximum is ${CAMPAIGN_SUBJECT_MAX}.`;
  }
  // A newline in a subject is a header-injection attempt in every mail system ever written.
  if (/[\r\n]/.test(subject)) return "The subject cannot contain line breaks.";

  const preheader = draft.preheader?.trim() ?? "";
  if (preheader.length > CAMPAIGN_PREHEADER_MAX) {
    return `The preview line is ${preheader.length} characters; the maximum is ${CAMPAIGN_PREHEADER_MAX}.`;
  }
  /*
   * Checked even though the preheader is rendered into the BODY rather than a header. It is one line
   * of text in an inbox list, and a newline in it would break the hidden span it lives in.
   */
  if (/[\r\n]/.test(preheader)) return "The preview line cannot contain line breaks.";
  if (!body) return "A message body is required.";
  if (body.length > CAMPAIGN_BODY_MAX) {
    return `The message is ${body.length} characters; the maximum is ${CAMPAIGN_BODY_MAX}.`;
  }

  /*
   * The attribution rule, checked here so the caller gets a sentence rather than a constraint
   * violation. The CHECK on `email_campaigns` is what makes it TRUE — this is only the better error
   * message, and removing the constraint in favour of this would be the mistake.
   */
  const scope = draft.scope ?? "platform";
  if (scope === "tenant" && !draft.workspaceId) {
    return "A tenant send must name a workspace.";
  }
  if (scope === "platform" && draft.workspaceId) {
    return "A platform-wide send must not name a workspace.";
  }
  return null;
}

/** A per-recipient unsubscribe token. CSPRNG, never derived from the user id. */
function newUnsubscribeToken(): string {
  /*
   * 32 bytes. The token is the ONLY credential in a one-click unsubscribe — it has to work without a
   * session, because the mail client makes the request. Derived tokens (a hash of the user id, a
   * counter) would let anyone holding one enumerate everybody else's.
   */
  return randomBytes(32).toString("base64url");
}

/**
 * Render the campaign for ONE recipient.
 *
 * ## Order of operations, and why it is not negotiable
 *
 * Merge tags are substituted into the PLAIN TEXT, and only then is the text escaped and wrapped in
 * HTML. Doing it the other way — rendering first, substituting into the markup afterwards — would
 * insert an unescaped customer name into HTML, so a customer whose name contains `<` or `&` would
 * either break the email or inject markup into it. `broadcastBodyToHtml` does the escaping, so the
 * substitution has to happen upstream of it.
 *
 * `values` omitted means "render the template as written", which is what the archive view wants.
 */
export function renderCampaign(
  draft: { subject: string; body: string; preheader?: string | null },
  values?: MergeTagValues,
): string {
  const bodyText = values ? applyMergeTags(draft.body, values) : draft.body;
  const preheader = draft.preheader
    ? values
      ? applyMergeTags(draft.preheader, values)
      : draft.preheader
    : undefined;

  return broadcastEmailHtml({
    /*
     * The subject is merged too. An operator writing "A gift for you, {{first_name}}" reasonably
     * expects it to work in the heading as well as the body, and leaving it literal there would look
     * like the feature half-working.
     */
    heading: values ? applyMergeTags(draft.subject.trim(), values) : draft.subject.trim(),
    bodyText,
    unsubscribeAddress: unsubscribeAddress(),
    ...(preheader ? { preheader } : {}),
  });
}

/** The subject line one recipient sees, with merge tags resolved. */
export function renderCampaignSubject(subject: string, values?: MergeTagValues): string {
  const trimmed = subject.trim();
  return values ? applyMergeTags(trimmed, values) : trimmed;
}

export interface CampaignPreview {
  html: string;
  /** The subject as a recipient sees it, with merge tags resolved. */
  subject: string;
  audience: ResolvedEmailAudience;
  categoryLabel: string;
  categoryDescription: string;
  usesMergeTags: boolean;
  /** The stand-in details the preview was rendered with, or null when no tags are used. */
  sampleValues: MergeTagValues | null;
}

/**
 * What this campaign would do, without doing it. Same resolver the sender uses.
 *
 * The preview is rendered with SAMPLE merge values rather than left as raw `{{first_name}}`, because
 * the whole point of previewing is to see what a recipient receives — and "Hi {{first_name}}," is not
 * what anybody receives. The samples are obviously fake (`Ada Okoro`), never a real customer: a
 * preview must not disclose someone's name and address to whoever is composing, and a real-looking
 * name would make an operator think the preview was addressed to that person.
 */
export async function previewCampaign(draft: CampaignDraft): Promise<CampaignPreview> {
  const category = draft.category as EmailCategory;
  const usesTags = usesMergeTags(draft.body) || usesMergeTags(draft.subject);
  return {
    html: renderCampaign(
      { subject: draft.subject, body: draft.body, preheader: draft.preheader },
      PREVIEW_MERGE_VALUES,
    ),
    subject: renderCampaignSubject(draft.subject, PREVIEW_MERGE_VALUES),
    audience: await resolveEmailAudience(category),
    categoryLabel: EMAIL_CATEGORY_LABELS[category] ?? category,
    categoryDescription: EMAIL_CATEGORY_DESCRIPTIONS[category] ?? "",
    /** So the composer can say the preview used stand-in details rather than a real customer's. */
    usesMergeTags: usesTags,
    sampleValues: usesTags ? PREVIEW_MERGE_VALUES : null,
  };
}

export interface CampaignDetail {
  campaign: Record<string, any>;
  /** Per-recipient rows, straight from the send log. */
  records: {
    email: string;
    firstName: string | null;
    status: string;
    skipReason: string | null;
    providerMessageId: string | null;
    sentAt: Date | null;
  }[];
  /** How many rows the campaign has in total, since `records` is capped. */
  recordCount: number;
  /** Counted FROM the send rows, not from the campaign's counters. See below. */
  observed: { sent: number; failed: number; skipped: number; queued: number };
}

/**
 * One campaign, with the delivery record for each recipient.
 *
 * ## Why `observed` is counted from the rows rather than read off the campaign
 *
 * `email_campaigns.sent_count` is the counter the delivery jobs increment. `observed` is derived by
 * counting `email_sends` rows. They should agree, and showing both is what makes a disagreement
 * visible instead of invisible — if a counter ever drifted, the totals would still look plausible
 * while the per-recipient list told a different story. The screen labels this "straight from the send
 * log" for that reason.
 */
export async function campaignDetail(
  campaignId: number,
  opts?: { limit?: number },
): Promise<CampaignDetail | null> {
  const [campaign] = await db
    .select()
    .from(emailCampaigns)
    .where(eq(emailCampaigns.id, campaignId));
  if (!campaign) return null;

  const limit = Math.min(opts?.limit ?? 200, 1_000);

  const records = await db
    .select({
      email: emailSends.email,
      firstName: emailSends.firstName,
      status: emailSends.status,
      skipReason: emailSends.skipReason,
      providerMessageId: emailSends.providerMessageId,
      sentAt: emailSends.sentAt,
    })
    .from(emailSends)
    .where(eq(emailSends.campaignId, campaignId))
    .orderBy(emailSends.id)
    .limit(limit);

  const counts: any = await db.execute(sql`
    SELECT
      count(*)::int                                             AS total,
      count(*) FILTER (WHERE status = 'sent')::int              AS sent,
      count(*) FILTER (WHERE status = 'failed')::int            AS failed,
      count(*) FILTER (WHERE status IN ('suppressed','unsubscribed','gone'))::int AS skipped,
      count(*) FILTER (WHERE status = 'queued')::int            AS queued
      FROM email_sends
     WHERE campaign_id = ${campaignId}
  `);
  const c: any = Array.isArray(counts) ? counts[0] : (counts?.rows?.[0] ?? {});
  const n = (v: unknown) => Number(v ?? 0) || 0;

  return {
    campaign: {
      ...campaign,
      categoryLabel: EMAIL_CATEGORY_LABELS[campaign.category as EmailCategory] ?? campaign.category,
    },
    records,
    recordCount: n(c.total),
    observed: {
      sent: n(c.sent),
      failed: n(c.failed),
      skipped: n(c.skipped),
      queued: n(c.queued),
    },
  };
}

export interface CampaignCreated {
  campaignId: number;
  /** True when an existing campaign was returned for a repeated idempotency key. */
  deduplicated: boolean;
  recipientCount: number;
  enqueued: number;
  estimatedMinutes: number;
}

/**
 * Create the campaign and fan it out.
 *
 * ## Order of operations, and why
 *
 * The campaign row is written FIRST, because its id is what every `email_sends` row and every outbox
 * dedupe key is built from. Queueing before the record existed would produce rows referencing
 * nothing, so a partially-completed fan-out could not be identified, finished or explained.
 *
 * Then, per recipient: one `email_sends` row (with its token), then one outbox row pointing at it.
 * That order matters too — an outbox row whose `campaign_send_id` referenced a missing send would be
 * claimed by the worker and fail its re-check with no way to record why.
 */
export async function createCampaign(
  draft: CampaignDraft,
  actor: { id: string; email: string | null },
): Promise<CampaignCreated> {
  const invalid = validateCampaign(draft);
  if (invalid) throw new Error(invalid);

  const category = draft.category as EmailCategory;
  const subject = draft.subject.trim();
  const scope = draft.scope ?? "platform";
  const idempotencyKey = draft.idempotencyKey?.trim() || `campaign:${randomBytes(16).toString("hex")}`;

  /*
   * ── The idempotency claim ────────────────────────────────────────────────────
   *
   * `onConflictDoNothing` on the unique `idempotency_key`. An empty result means a campaign already
   * exists for this key, so this is a resubmission — the existing campaign is returned and NOTHING is
   * enqueued. An operator double-clicking Send therefore cannot mail the audience twice, and neither
   * can a retried HTTP request.
   */
  const inserted = await db
    .insert(emailCampaigns)
    .values({
      workspaceId: scope === "tenant" ? draft.workspaceId! : null,
      scope,
      category,
      subject,
      preheader: draft.preheader?.trim() || null,
      body: draft.body,
      status: "queued",
      idempotencyKey,
      createdBy: actor.id,
      createdByEmail: actor.email,
    })
    .onConflictDoNothing({ target: emailCampaigns.idempotencyKey })
    .returning({ id: emailCampaigns.id });

  if (inserted.length === 0) {
    const [existing] = await db
      .select({ id: emailCampaigns.id, recipientCount: emailCampaigns.recipientCount })
      .from(emailCampaigns)
      .where(eq(emailCampaigns.idempotencyKey, idempotencyKey));
    return {
      campaignId: existing!.id,
      deduplicated: true,
      recipientCount: existing!.recipientCount,
      enqueued: 0,
      estimatedMinutes: 0,
    };
  }

  const campaignId = inserted[0]!.id;

  /*
   * The audience, materialised once. This is the only place the full recipient list is built, and
   * `resolveEmailAudience` refuses rather than truncates above `MAX_CAMPAIGN_RECIPIENTS`.
   */
  const audience = await resolveEmailAudience(category, { withIds: true });

  await db
    .update(emailCampaigns)
    .set({ recipientCount: audience.recipientCount })
    .where(eq(emailCampaigns.id, campaignId));

  const html = renderCampaign({ subject, body: draft.body });
  const startedAt = Date.now();
  let enqueued = 0;

  for (let i = 0; i < audience.recipients.length; i++) {
    const recipient = audience.recipients[i]!;

    /*
     * One send row per recipient. `onConflictDoNothing` on (campaign_id, user_id) makes a re-run of a
     * half-finished fan-out skip the recipients it already handled, so finishing a partial campaign
     * needs no record of where it stopped.
     */
    const sendRow = await db
      .insert(emailSends)
      .values({
        campaignId,
        userId: recipient.userId,
        email: recipient.email,
        firstName: recipient.firstName,
        lastName: recipient.lastName,
        unsubscribeToken: newUnsubscribeToken(),
        status: "queued",
      })
      .onConflictDoNothing({ target: [emailSends.campaignId, emailSends.userId] })
      .returning({ id: emailSends.id });

    if (sendRow.length === 0) continue; // already enqueued by an earlier run

    // See the broadcast module: `batch + 1` so even the first batch is one interval out.
    const batch = Math.floor(i / CAMPAIGN_BATCH_SIZE);
    const nextAttemptAt = new Date(startedAt + (batch + 1) * CAMPAIGN_BATCH_INTERVAL_MS);

    const outcome = await queueEmail({
      // Derived from the campaign and the person — never from a clock. See outbox.ts.
      dedupeKey: `campaign:${campaignId}:${recipient.userId}`,
      to: recipient.email,
      subject,
      html,
      category: CAMPAIGN_CATEGORY,
      userId: recipient.userId,
      campaignSendId: sendRow[0]!.id,
      nextAttemptAt,
    });
    if (outcome.queued) enqueued++;
  }

  const batches = Math.ceil(Math.max(audience.recipients.length, 1) / CAMPAIGN_BATCH_SIZE) + 1;

  return {
    campaignId,
    deduplicated: false,
    recipientCount: audience.recipientCount,
    enqueued,
    estimatedMinutes: Math.ceil((batches * CAMPAIGN_BATCH_INTERVAL_MS) / 60_000),
  };
}

export type CampaignDeliveryDecision =
  | {
      send: true;
      to: string;
      /** Headers the worker must attach, including the per-recipient unsubscribe. */
      headers: Record<string, string>;
      /**
       * The subject and body with this recipient's merge tags resolved.
       *
       * Returned from here rather than substituted by the worker, so the queue row can hold the
       * TEMPLATE and there is exactly one place that knows how a campaign becomes a message. The
       * worker overrides the row's stored subject and html with these.
       */
      subject: string;
      html: string;
    }
  | { send: false; reason: string; status: "suppressed" | "unsubscribed" | "gone" };

/**
 * The delivery-time gate. Called by the worker for every campaign row it claims.
 *
 * ## Why re-checking is the point, not a redundancy
 *
 * The audience was resolved when the campaign was created, and a paced fan-out can take over an
 * hour. In that window a customer may have unsubscribed or their address may have hard-bounced. The
 * resolved list is a snapshot; this is the current truth, and sending on the snapshot is how somebody
 * receives mail forty minutes after opting out of it.
 *
 * ## Suppression is checked before consent, and applies to required categories
 *
 * Order is deliberate: suppression is a fact about the ADDRESS and outranks anything the customer
 * chose, so it is answered first and the resulting `email_sends.status` distinguishes the two. A
 * combined boolean would make a bounce and an unsubscribe indistinguishable in the campaign record,
 * and they need different operator responses.
 */
export async function prepareCampaignDelivery(
  sendId: number,
): Promise<CampaignDeliveryDecision> {
  const [row] = await db
    .select({
      id: emailSends.id,
      email: emailSends.email,
      userId: emailSends.userId,
      firstName: emailSends.firstName,
      lastName: emailSends.lastName,
      token: emailSends.unsubscribeToken,
      status: emailSends.status,
      campaignId: emailSends.campaignId,
      category: emailCampaigns.category,
      subject: emailCampaigns.subject,
      preheader: emailCampaigns.preheader,
      body: emailCampaigns.body,
    })
    .from(emailSends)
    .innerJoin(emailCampaigns, eq(emailCampaigns.id, emailSends.campaignId))
    .where(eq(emailSends.id, sendId));

  if (!row) {
    return { send: false, reason: "send row no longer exists", status: "gone" };
  }

  /*
   * Suppression first. Applies even when the category is contractual: a bounced security email
   * reaches nobody, and continuing to mail a dead address damages deliverability for every other
   * customer. See suppression.ts for the full reasoning.
   */
  const suppression = await suppressionFor(row.email);
  if (suppression) {
    return {
      send: false,
      status: "suppressed",
      reason: `address suppressed (${suppression.reason})`,
    };
  }

  /*
   * Consent second. `isSubscribedToCategory` short-circuits to true for a required category without
   * querying, because no representable row could turn one off.
   */
  if (row.userId) {
    const subscribed = await isSubscribedToCategory(row.userId, row.category as EmailCategory);
    if (!subscribed) {
      return {
        send: false,
        status: "unsubscribed",
        reason: `customer unsubscribed from ${row.category} after the audience was resolved`,
      };
    }
  }

  /*
   * ── Merge tags, resolved NOW ────────────────────────────────────────────────
   *
   * The name is re-read from `users` when the account still exists, falling back to what was captured
   * at fan-out. A paced campaign can take over an hour, so a customer who corrects the spelling of
   * their name in that window gets the corrected one — and a customer whose account has since gone
   * still gets a grammatical greeting from the captured value rather than "Hi ,".
   */
  let values: MergeTagValues = {
    firstName: row.firstName,
    lastName: row.lastName,
    email: row.email,
  };
  if (row.userId) {
    const [current] = await db
      .select({ firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(eq(users.id, row.userId));
    if (current) {
      values = {
        firstName: current.firstName ?? row.firstName,
        lastName: current.lastName ?? row.lastName,
        email: row.email,
      };
    }
  }

  return {
    send: true,
    to: row.email,
    headers: unsubscribeHeaders(row.token, row.category),
    subject: renderCampaignSubject(row.subject, values),
    html: renderCampaign(
      { subject: row.subject, body: row.body, preheader: row.preheader },
      values,
    ),
  };
}

/**
 * The unsubscribe headers for one recipient.
 *
 * ## Why this carries an https URL when `emailLinkPolicy` refuses product links
 *
 * The policy is about the message BODY: an anchor a customer clicks inside an email teaches the
 * habit that phishing depends on, and `emailLinkPolicy.test.ts` enforces that against `email.ts`.
 * `List-Unsubscribe` is different in kind — it is consumed by the mail client, which renders its own
 * native unsubscribe control in its chrome. The customer is not being taught to click links in
 * PulsePay messages, because there is no link in the message. The body still carries only a
 * `mailto:`.
 *
 * Both forms are offered. RFC 8058 one-click requires an https URI and a
 * `List-Unsubscribe-Post` header; the `mailto:` remains for clients that do not implement it, which
 * is what the legacy broadcast relies on.
 *
 * A REQUIRED category gets NO unsubscribe headers at all. Offering a mail client an unsubscribe
 * control on a security notice invites it to offer "block these messages" on the mail that protects
 * the account — and some clients act on it without asking. The header set has to match what the
 * product will actually honour, and a required category will not honour an opt-out.
 */
export function unsubscribeHeaders(
  token: string,
  category: string,
): Record<string, string> {
  if (!isOptionalCategory(category)) return {};

  const base = emailConfig.appOrigin?.replace(/\/+$/, "");
  const mailto = `<mailto:${unsubscribeAddress()}?subject=Unsubscribe>`;

  /*
   * No origin configured means no one-click form — the mailto alone. Fabricating a host would
   * produce a header pointing at a domain that does not answer, and a mail client that tried it
   * would report the unsubscribe as failed to the customer.
   */
  if (!base) return { "List-Unsubscribe": mailto };

  const oneClick = `${base}/api/email/unsubscribe/${encodeURIComponent(token)}`;
  return {
    "List-Unsubscribe": `<${oneClick}>, ${mailto}`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

/**
 * Record what happened to one recipient, and count it exactly once.
 *
 * ## The idempotency claim is the status transition
 *
 * `WHERE id = $1 AND status = 'queued'`. Only the update that actually moves the row off `queued`
 * returns anything, and only that caller increments the campaign counter. A redelivered job — a
 * stale claim recovered by the worker, a provider retry — finds the row already moved, returns zero
 * rows, and increments nothing. Without this the counters drift upward on every retry and a campaign
 * reports more sends than it had recipients.
 *
 * ## The increment is SQL arithmetic, not read-modify-write
 *
 * `SET sent_count = sent_count + 1` is evaluated by the database against the current row under its
 * own row lock. Reading the value into JavaScript and writing back `value + 1` looks correct in
 * isolation and loses increments under concurrency: two jobs read 5, both write 6, and one send
 * vanishes from the record while the customer still received it.
 */
export async function recordCampaignSendResult(
  sendId: number,
  outcome:
    | { kind: "sent"; providerMessageId: string | null }
    | { kind: "failed"; error: string }
    | { kind: "skipped"; status: "suppressed" | "unsubscribed" | "gone"; reason: string },
): Promise<{ counted: boolean; campaignId: number | null }> {
  const nextStatus =
    outcome.kind === "sent" ? "sent" : outcome.kind === "failed" ? "failed" : outcome.status;

  const claimed = await db
    .update(emailSends)
    .set({
      status: nextStatus,
      sentAt: outcome.kind === "sent" ? new Date() : null,
      providerMessageId: outcome.kind === "sent" ? outcome.providerMessageId : null,
      skipReason:
        outcome.kind === "sent"
          ? null
          : outcome.kind === "failed"
            ? outcome.error.slice(0, 500)
            : outcome.reason.slice(0, 500),
    })
    .where(and(eq(emailSends.id, sendId), eq(emailSends.status, "queued")))
    .returning({ id: emailSends.id, campaignId: emailSends.campaignId });

  if (claimed.length === 0) {
    /*
     * Already accounted for. Not an error and not logged loudly: it is the expected outcome of a
     * redelivery, and it is what makes the counters trustworthy.
     */
    return { counted: false, campaignId: null };
  }

  const campaignId = claimed[0]!.campaignId;

  /*
   * A `gone` row is counted as failed. The send row exists, so somebody was in this campaign and did
   * not receive it; leaving it out of both counters would make `sent + failed < recipient_count`
   * with nothing to explain the gap.
   */
  const column = outcome.kind === "sent" ? "sent_count" : "failed_count";
  /*
   * Arithmetic IN the statement. Never `SELECT` then `UPDATE ... = value + 1` in JavaScript.
   *
   * This was deliberately mutated to the read-modify-write form to check the concurrency test could
   * actually detect it: with 20 simultaneous results, `sent_count` came out as 1 — nineteen sends
   * vanished from the record while every customer still received their email. The database evaluates
   * this expression against the current row under its own lock, so no update can be lost.
   */
  await db.execute(sql`
    UPDATE email_campaigns
       SET ${sql.raw(column)} = ${sql.raw(column)} + 1
     WHERE id = ${campaignId}
  `);

  if (outcome.kind === "sent") {
    /*
     * A `delivered` event is NOT written here. The provider accepted the message; acceptance is not
     * delivery, and writing one would make the Campaigns screen report a delivery that may still
     * bounce. Real `delivered` events arrive by webhook.
     */
  }

  await maybeCompleteCampaign(campaignId);
  return { counted: true, campaignId };
}

/**
 * Mark the campaign complete, exactly once.
 *
 * ## Why this is one conditional UPDATE and not a read-then-write
 *
 * The last few delivery jobs can finish simultaneously. Each would read "all recipients accounted
 * for" and each would fire the completion — several `completed_at` writes, and if completion ever
 * gains a side effect (a summary email, a webhook) it fires several times.
 *
 * `WHERE completed_at IS NULL AND sent_count + failed_count >= recipient_count` makes the database
 * arbitrate: the predicate is evaluated under the row lock, so exactly one concurrent UPDATE sees
 * `completed_at IS NULL` and the rest match nothing. The winner is whoever gets there first, and
 * there is always exactly one.
 *
 * `>=` rather than `=` deliberately. If the counters ever overshoot — a bug, a manual correction — a
 * campaign that can never satisfy `=` would stay `sending` forever and look stuck. Completion should
 * be robust to that; it is a status, not an invariant.
 */
export async function maybeCompleteCampaign(campaignId: number): Promise<{ completed: boolean }> {
  const claimed: any = await db.execute(sql`
    UPDATE email_campaigns
       SET status = 'completed',
           completed_at = now()
     WHERE id = ${campaignId}
       AND completed_at IS NULL
       AND sent_count + failed_count >= recipient_count
    RETURNING id
  `);

  const rows: any[] = Array.isArray(claimed) ? claimed : (claimed?.rows ?? []);
  return { completed: rows.length > 0 };
}

/** Resolve an unsubscribe token to its recipient. Null when the token matches nothing. */
export async function resolveUnsubscribeToken(token: string): Promise<{
  sendId: number;
  userId: string | null;
  email: string;
  category: string;
  campaignId: number;
} | null> {
  if (!token) return null;
  const [row] = await db
    .select({
      sendId: emailSends.id,
      userId: emailSends.userId,
      email: emailSends.email,
      campaignId: emailSends.campaignId,
      category: emailCampaigns.category,
    })
    .from(emailSends)
    .innerJoin(emailCampaigns, eq(emailCampaigns.id, emailSends.campaignId))
    .where(eq(emailSends.unsubscribeToken, token));
  return row ?? null;
}

/** Campaign list for the admin screen, newest first. Tenant-scoped when a workspace is given. */
export async function listCampaigns(opts?: {
  limit?: number;
  workspaceId?: string | null;
}) {
  const limit = Math.min(opts?.limit ?? 50, 200);

  /*
   * A tenant read filters `workspace_id = $1`. Platform rows have a NULL workspace and therefore
   * cannot match — which is the property the CHECK constraint exists to guarantee, rather than
   * something this query has to remember to exclude.
   */
  const rows = opts?.workspaceId
    ? await db
        .select()
        .from(emailCampaigns)
        .where(eq(emailCampaigns.workspaceId, opts.workspaceId))
        .orderBy(desc(emailCampaigns.createdAt))
        .limit(limit)
    : await db.select().from(emailCampaigns).orderBy(desc(emailCampaigns.createdAt)).limit(limit);

  if (rows.length === 0) return [];

  /*
   * Event counts per campaign, in one grouped query rather than one per row. `delivered`, `open`,
   * `click`, `bounce` and `complaint` are reported separately because collapsing them into a single
   * "engagement" number is how a bounce rate becomes invisible.
   */
  const ids = rows.map((r) => r.id);
  const eventRows: any = await db.execute(sql`
    SELECT s.campaign_id AS campaign_id, e.event_type AS event_type, count(*)::int AS n
      FROM email_events e
      JOIN email_sends s ON s.id = e.send_id
     WHERE s.campaign_id = ANY(${sql.raw(`ARRAY[${ids.join(",")}]`)})
     GROUP BY s.campaign_id, e.event_type
  `);
  const evs: any[] = Array.isArray(eventRows) ? eventRows : (eventRows?.rows ?? []);

  const byCampaign = new Map<number, Record<string, number>>();
  for (const e of evs) {
    const id = Number(e.campaign_id);
    const bucket = byCampaign.get(id) ?? {};
    bucket[String(e.event_type)] = Number(e.n) || 0;
    byCampaign.set(id, bucket);
  }

  return rows.map((r) => ({
    ...r,
    events: {
      delivered: byCampaign.get(r.id)?.delivered ?? 0,
      open: byCampaign.get(r.id)?.open ?? 0,
      click: byCampaign.get(r.id)?.click ?? 0,
      bounce: byCampaign.get(r.id)?.bounce ?? 0,
      complaint: byCampaign.get(r.id)?.complaint ?? 0,
    },
  }));
}

/** Record a provider delivery event against a send. Idempotent on `providerEventId`. */
export async function recordEmailEvent(input: {
  sendId: number;
  eventType: "open" | "click" | "bounce" | "complaint" | "delivered";
  detail?: string | null;
  providerEventId?: string | null;
  workspaceId?: string | null;
}): Promise<{ recorded: boolean }> {
  const written = await db
    .insert(emailEvents)
    .values({
      sendId: input.sendId,
      eventType: input.eventType,
      detail: input.detail ? String(input.detail).slice(0, 1_000) : null,
      providerEventId: input.providerEventId ?? null,
      workspaceId: input.workspaceId ?? null,
    })
    .onConflictDoNothing({ target: emailEvents.providerEventId })
    .returning({ id: emailEvents.id });
  return { recorded: written.length > 0 };
}

/** Find the send a provider message id belongs to, for attributing an inbound event. */
export async function sendByProviderMessageId(providerMessageId: string) {
  const [row] = await db
    .select({ id: emailSends.id, email: emailSends.email, campaignId: emailSends.campaignId })
    .from(emailSends)
    .where(eq(emailSends.providerMessageId, providerMessageId));
  return row ?? null;
}
