/**
 * 9PSB inbound webhook provider.
 * ─────────────────────────────────────────────────────────────────────────────
 * Implemented strictly from "WALLET AS A SERVICE (Version 3)" §9, §9a, §9b, §15.
 * Every field name below is copied from those tables — nothing is inferred.
 *
 * §9  Event routing: 9PSB appends a query param to OUR webhook URL to say what
 *     kind of event it is. Supported: `?event=transfer`, `?event=account-upgrade`.
 *
 * §9  Ack contract: we MUST respond with
 *       { "success": true, "code": "00", "status": "SUCCESS", "message": "Acknowledged" }
 *     Anything else is treated as unsuccessful and retried up to 10 times (v3.1 §9).
 *
 * §9a Auth: "This webhook should be protected only using BASIC AUTH i.e.
 *     username and password" → `Authorization: Basic base64(username:password)`.
 *     NOT an HMAC. See verifyPsbWebhookBasicAuth in security.ts.
 *
 * §9a Two payload shapes for the SAME transfer event — the client picks one:
 *       SHORT: flat, lower-case keys (amount, sourceaccount, sendername,
 *              nipsessionid, accountnumbser*, narration, transactionref, orderref)
 *       LONG : nested (transaction.externalreference, order.amount,
 *              customer.account.{number,senderaccountnumber,sendername,...})
 *     * `accountnumbser` is spelled that way in the doc (a typo on their side).
 *       We accept both spellings so either build works.
 *
 * §9a "Clients are advised to call the notification_requery API to confirm every
 *      inflow notification." → confirm() below. This is what authorizes credit.
 *
 * §15 notification_requery takes { sessionID, accountNumber }, where for the
 *     LONG format the sessionID equivalent is `externalReference`.
 */

import { createHash } from "crypto";
import * as psb from "../psb-waas";
import { verifyPsbWebhookBasicAuth, diagnosePsbWebhookBasicAuth } from "../security";
import { logSecurityEvent } from "../securityTelemetry";
import type {
  InboundWebhookProvider,
  InboundWebhookContext,
  NormalizedInboundEvent,
  InboundConfirmation,
} from "./InboundWebhookProvider";

function str(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  const s = String(v).trim();
  return s === "" ? undefined : s;
}

/**
 * The §9b upgrade fields, tolerant of an envelope and of naming drift.
 * ─────────────────────────────────────────────────────────────────────────────
 * 9PSB's confirmed body is flat camelCase:
 *
 *   { "accountNumber": "1100068645", "status": "Completed", "message": "Account upgraded to tierX" }
 *
 * and that is what this reads first. The tolerance exists because of what happens
 * when it is WRONG: an upgrade we cannot classify carries no amount, so it fails the
 * `mentionsMoney` test, is classified `ignored`, and is answered `200` with our
 * success envelope. 9PSB record it delivered and never retry, the customer stays on
 * Tier 1, and nothing anywhere is flagged. A one-word rename on their side is
 * therefore a permanent, silent loss of every approval — the same failure mode that
 * has already bitten this file twice, for LONG-format credits and for meter tokens.
 *
 * So a nested envelope (`data`/`Data`/`payload`/`body`) and the obvious spelling
 * variants are accepted. This is not guessing at semantics: `accountNumber` and
 * `account_number` mean the same thing, and refusing the second while acking it 200
 * serves nobody.
 *
 * ── WHAT IT REFUSES TO DO ────────────────────────────────────────────────────
 *
 * Match anything carrying money. A transfer payload has lowercase `accountnumber`
 * plus `amount`, and a reversal looks the same; misreading either as an upgrade
 * would drop a real credit. So `amount` and `nipsessionid` anywhere in the candidate
 * object disqualify it, and lowercase `accountnumber` is deliberately NOT accepted as
 * an alias — that spelling is the transfer shape's, and the two must stay
 * distinguishable.
 */
function resolveUpgradeFields(body: unknown): {
  accountNumber?: string;
  status?: string;
  message?: string;
  /** True when something upgrade-shaped was present but incomplete — worth alarming on. */
  partial: boolean;
} {
  const root = (body ?? {}) as Record<string, any>;
  const candidates: Record<string, any>[] = [root];
  for (const key of ["data", "Data", "payload", "body"]) {
    const nested = root[key];
    if (nested && typeof nested === "object" && !Array.isArray(nested)) candidates.push(nested);
  }

  let sawAny = false;

  for (const o of candidates) {
    // Money markers disqualify this object outright — see the docblock.
    if (str(o.amount) !== undefined || str(o.nipsessionid) !== undefined) continue;

    const accountNumber =
      str(o.accountNumber) ??
      str(o.account_number) ??
      str(o.accountNo) ??
      str(o.walletAccountNumber);
    const status =
      str(o.status) ?? str(o.upgradeStatus) ?? str(o.upgrade_status) ?? str(o.requestStatus);
    const message = str(o.message) ?? str(o.reason) ?? str(o.description);

    if (accountNumber || status) sawAny = true;
    if (accountNumber && status) {
      return { accountNumber, status, message, partial: false };
    }
  }

  return { partial: sawAny };
}

/**
 * A stable idempotency key for a notification that names no reference at all.
 * ─────────────────────────────────────────────────────────────────────────────
 * Two wrong answers were in use here, and they fail in opposite directions:
 *
 *   · `""` — what the bank-credit branches used. An empty string is FALSY, so
 *     `handleInboundWebhook` treated a real inflow as "nothing to key on" and acked it
 *     `200` with no credit, no quarantine and no alert. Money silently dropped.
 *
 *   · `Date.now()` — unique per DELIVERY rather than per EVENT, which inverts the whole
 *     purpose of the field: every retry of one notification becomes a brand-new one. This
 *     was already fixed for reversals (see below) and is the pattern being avoided here.
 *
 * A digest of the payload is stable across retries and distinct between events, which is
 * exactly what the `UNIQUE (provider, event_ref)` mutex needs. It cannot be correlated to a
 * transaction — nothing can, the provider gave us no reference — so the event is recorded and
 * alarmed rather than credited, which is the honest outcome.
 */
function unreferencedRef(kind: string, body: unknown): string {
  return `unref:${kind}:${createHash("sha256")
    .update(JSON.stringify(body ?? {}))
    .digest("hex")
    .slice(0, 32)}`;
}

/**
 * The idempotency key for a reversal that names no reference we recognise.
 *
 * ── WHY THE OLD ONE WAS DANGEROUS ────────────────────────────────────────────
 *
 * This was `rvsl:${Date.now()}`. A timestamp is unique per DELIVERY, not per EVENT,
 * which inverts the entire purpose of the field: `providerRef` is the value the
 * `UNIQUE (provider, event_ref)` mutex dedupes on, so a clock reading guarantees that
 * every retry of one reversal is treated as a brand-new reversal. 9PSB retry up to ten
 * times (WaaS v3.1 §9), so one unreferenced reversal could open ten mutex rows, ten
 * queue rows, and — before the confirmation gate added alongside this — ten
 * independent attempts to return money.
 *
 * ── WHAT REPLACES IT ─────────────────────────────────────────────────────────
 *
 * A digest of the fields that identify the reversal itself. The same payload delivered
 * twice now produces the same key, which is what makes the mutex work.
 *
 * ── THE TRADE-OFF, STATED PLAINLY ────────────────────────────────────────────
 *
 * Two genuinely distinct reversals with identical account, amount, narration and
 * sender would collide, and the second would be deduped away as a duplicate. That is a
 * real cost, and it is the better side of the trade for two reasons:
 *
 *   1. Money safety no longer rests on this key. `confirm()` now requires a TSQ that
 *      says the original payout FAILED before anything is returned, and
 *      `autoReverseFailedTransfer` only acts on a still-pending transfer. A dropped
 *      duplicate cannot cause a double refund; an undeduped replay could.
 *
 *   2. A reversal with no reference cannot be matched to a transfer anyway — it lands
 *      in the unmatched-reversal exception path for a human. Ten copies of that
 *      exception is worse than one, not better.
 */
function reversalFallbackRef(b: Record<string, any>): string {
  const identity = [
    str(b.accountnumber) ?? str(b.customer?.account?.number) ?? "",
    str(b.order?.amountpaid) ?? str(b.order?.amount) ?? str(b.amount) ?? "",
    str(b.narration) ?? "",
    str(b.customer?.account?.sendername) ?? "",
    str(b.sourcebank) ?? "",
    str(b.nipsessionid) ?? "",
  ].join("|");
  return `rvsl:${createHash("sha256").update(identity, "utf8").digest("hex").slice(0, 32)}`;
}

export class PsbInboundWebhook implements InboundWebhookProvider {
  readonly name = "psb";

  get enabled(): boolean {
    // The webhook can only be authenticated when both Basic Auth credentials
    // are configured; requery additionally needs the WAAS credentials.
    return !!(process.env.PSB_WEBHOOK_USERNAME && process.env.PSB_WEBHOOK_PASSWORD);
  }

  authenticate(ctx: InboundWebhookContext): boolean {
    const header = ctx.headers["authorization"];
    const raw = Array.isArray(header) ? header[0] : header;

    /*
     * The DECISION stays on `verifyPsbWebhookBasicAuth`, unchanged. That is what the existing
     * webhook suites mock, and re-pointing the gate at a different function silently broke every
     * one of them — the mock returned `undefined` for the new name and a valid delivery started
     * 401-ing. The pass/fail contract must not move.
     */
    const ok = verifyPsbWebhookBasicAuth(raw);

    /*
     * On FAILURE only, record WHY — the one thing the production incident lacked.
     *
     * Every 9PSB inbound delivery has been rejected on auth, and the rejection said only
     * "authentication failed". This logs the distinguishing facts and no secret: the presented
     * username (the shared identifier, so "they send X, we expect Y" is visible at a glance), which
     * half matched, the scheme (to catch a `Bearer`/custom-header caller a password rotation would
     * never fix), and the LENGTHS of the secrets — never the password itself.
     *
     * It goes to the process log (readable via `railway logs`) rather than a security event, so a
     * scanner spraying credentials cannot flood `security_events`; the generic pipeline still raises
     * `webhook_signature_fail` for the alerting view.
     *
     * Wrapped and function-guarded because a test may mock `security` with only
     * `verifyPsbWebhookBasicAuth` present — the diagnostic is best-effort and must never be able to
     * turn a rejection into a thrown error.
     */
    if (!ok) {
      try {
        if (typeof diagnosePsbWebhookBasicAuth === "function") {
          const d = diagnosePsbWebhookBasicAuth(raw);
          console.warn(
            `[9PSB Webhook AUTH FAIL] reason=${d.reason} ` +
              `presentedUsername=${JSON.stringify(d.presentedUsername ?? null)} ` +
              `scheme=${JSON.stringify(d.presentedScheme ?? null)} ` +
              `usernameMatched=${d.usernameMatched ?? "n/a"} passwordMatched=${d.passwordMatched ?? "n/a"} ` +
              `expectedUserLen=${d.expectedUsernameLength ?? "n/a"} presentedUserLen=${d.presentedUsernameLength ?? "n/a"} ` +
              `expectedPassLen=${d.expectedPasswordLength ?? "n/a"} presentedPassLen=${d.presentedPasswordLength ?? "n/a"}`,
          );
        }
      } catch {
        /* diagnostics are best-effort — never let them fail an auth rejection */
      }
    }
    return ok;
  }

  /**
   * Work out which event this is.
   *
   * WHY NOT JUST THE QUERY PARAM
   * The PDF describes an `?event=` query param, but 9PSB's own integration guide
   * asks for a SINGLE webhook URL and then lists three payload types to "listen
   * for", with no event parameter anywhere in the samples. If they post to the
   * bare URL, keying off the query param alone classifies a real credit as
   * `ignored` — and because we still ack 200 with their success shape, 9PSB
   * counts it delivered and never retries. The money is silently never credited.
   *
   * So the payload shape is the source of truth, and the query param is only a
   * hint used when the body is ambiguous.
   */
  private detectEvent(
    ctx: InboundWebhookContext,
  ): "transfer" | "account-upgrade" | "reversal" | "meter-token" | "unknown" {
    const b = ctx.body ?? {};
    const hint = String(ctx.query?.event ?? "").toLowerCase().trim();

    /*
     * ── VAS METER TOKEN ──────────────────────────────────────────────────────
     * Checked FIRST, because it is the only 9PSB event that carries an explicit `eventType`, and
     * because getting it wrong is silent. The payload is
     *
     *   { billerId, customerId, customerName, reference, tokenDetails, debitAccount }
     *
     * which has no `amount`, no `accountnumber`, and no `accountNumber` + `status` pair. So before this
     * branch existed it fell through every test above to `unknown`, then failed the `mentionsMoney`
     * test, and was classified `ignored` — acked 200 with our success envelope and dropped. 9PSB would
     * have counted the notification delivered and never retried it, and the customer's electricity
     * token would have been destroyed by a handler that reported success.
     *
     * That is not a theoretical ordering concern. This is the ONLY route by which a token can reach us
     * for a vend that does not answer synchronously, and `billspayment/status` returns no token at all,
     * so for a slow electricity vend there is no second chance anywhere.
     *
     * Two independent discriminators, because either alone is fragile: their documented `eventType`,
     * and the shape. A payload carrying both a token and a reference is a token notification whatever
     * it calls itself.
     */
    const eventType = String((b as any).eventType ?? "").trim().toLowerCase();
    const hasTokenShape = str(b.tokenDetails) !== undefined && str(b.reference) !== undefined;
    if (hint === "meter-token" || eventType === "metertoken" || hasTokenShape) return "meter-token";

    /*
     * ── Account upgrade ──────────────────────────────────────────────────────
     * Distinctive shape: camelCase `accountNumber` with a status, and no money fields at
     * all. Transfer payloads use lower-case `accountnumber`, which `resolveUpgradeFields`
     * deliberately does not accept as an alias.
     *
     * The money guard is applied to the ROOT body as well as inside the resolver, because
     * an envelope carrying both an upgrade-looking `data` block and a top-level `amount` is
     * ambiguous, and an ambiguous money payload must not be routed down a path that moves
     * no money and acks 200.
     */
    const rootHasMoney = str(b.amount) !== undefined || str(b.nipsessionid) !== undefined;
    const upgrade = resolveUpgradeFields(b);
    if (!rootHasMoney && (hint === "account-upgrade" || upgrade.accountNumber !== undefined)) {
      return "account-upgrade";
    }

    // ── Reversal ─────────────────────────────────────────────────────────────
    // Checked BEFORE transfer: a reversal payload carries the same fields as a
    // LONG-format inflow, so shape alone cannot separate them. 9PSB's only
    // documented discriminator is the narration prefix, e.g.
    //   "RVSL-Trf virtual test/DCB063302906562011000"
    // Treating a reversal as an inflow would credit a wallet for money coming
    // BACK from a failed payout we already have a refund workflow for.
    const narration = str(b.narration) ?? "";
    if (hint === "reversal" || /(^|[^A-Z])RVSL/i.test(narration)) return "reversal";

    // ── Inflow / transfer ────────────────────────────────────────────────────
    const hasMoney =
      str(b.amount) !== undefined ||
      str(b.order?.amount) !== undefined ||
      str(b.order?.amountpaid) !== undefined;
    const hasDestination =
      str(b.accountnumber) !== undefined ||
      str(b.accountnumbser) !== undefined ||
      str(b.customer?.account?.number) !== undefined;
    if (hint === "transfer" || (hasMoney && hasDestination)) return "transfer";

    return "unknown";
  }

  parse(ctx: InboundWebhookContext): NormalizedInboundEvent {
    const b = ctx.body ?? {};
    const event = this.detectEvent(ctx);

    // ── VAS METER TOKEN ──────────────────────────────────────────────────────
    if (event === "meter-token") {
      const reference = str(b.reference);
      return {
        kind: "meter_token",
        /*
         * Their `reference` IS our reference echoed back, so it is already unique per transaction and
         * stable across retries — which is exactly what the idempotency mutex needs. Namespaced with a
         * prefix so it cannot collide with an inflow's `nipsessionid` in the same
         * `(provider, event_ref)` unique index.
         *
         * The fallback exists only so a payload missing its reference still gets a stable key and is
         * recorded rather than silently reprocessed on every retry. It cannot be correlated to a
         * transaction, and the handler says so loudly instead of guessing.
         */
        providerRef: reference
          ? `metertoken:${reference}`
          : `metertoken:unknown:${createHash("sha256").update(JSON.stringify(b ?? {})).digest("hex").slice(0, 32)}`,
        // Kept separate from providerRef: this is the value we decode a transaction id out of.
        merchantRef: reference,
        meterToken: str(b.tokenDetails),
        meterCustomerId: str(b.customerId),
        meterCustomerName: str(b.customerName),
        meterBillerId: str(b.billerId),
        /*
         * Deliberately NO `amount`. The payload does not carry one, and inventing a zero would put a
         * money field on an event that moves none — the sort of thing a later reader treats as real.
         */
        raw: b,
      };
    }

    // ── §9b ACCOUNT UPGRADE ────────────────────────────────────────────────
    if (event === "account-upgrade") {
      const u = resolveUpgradeFields(b);

      /*
       * ── CLASSIFIED AS AN UPGRADE, BUT UNREADABLE ─────────────────────────────────
       *
       * Reachable because `?event=account-upgrade` is a HINT that wins on its own — and
       * 9PSB were handed exactly that URL (docs/9psb-reply-2026-08-29.md item 6). So any
       * drift in their body shape lands here, not in the `ignored` tail, which makes this
       * the most likely silent-loss path in production rather than a corner case.
       *
       * What used to happen: `providerRef` became the literal `upgrade:unknown:`, the event
       * went down the money-less upgrade branch, `confirm()` refused it for having no
       * account number, and the pipeline marked it `skipped` — terminal, acked 200, no
       * alert, no tier, nothing to find afterwards.
       *
       * Two things were wrong with that and both are fixed here.
       *
       *   1. It was silent. It now raises a high-severity finding naming the keys received.
       *
       *   2. `upgrade:unknown:` was a COLLIDING key. Every unreadable upgrade, for every
       *      customer, produced the same idempotency ref — so the first one took the mutex
       *      and all the rest were deduped as replays of it and never even recorded. A
       *      digest of the body keys each distinct notification separately, which is what
       *      makes them individually visible.
       */
      if (!u.accountNumber || !u.status) {
        const keys = Object.keys((b ?? {}) as Record<string, unknown>).join(", ");
        console.error(
          `[9PSB Webhook] Upgrade notification classified but UNREADABLE — no tier changed. ` +
            `keys=[${keys}] account=${u.accountNumber ?? "?"} status=${u.status ?? "?"}`,
        );
        void logSecurityEvent("kyc_upgrade_webhook_unparsed", {
          severity: "high",
          endpoint: "webhook:9psb:account-upgrade",
          details:
            `9PSB delivered an account-upgrade notification we could not read: ` +
            `${u.accountNumber ? "account " + u.accountNumber : "NO account number"}, ` +
            `${u.status ? 'status "' + u.status + '"' : "NO status"}. Top-level keys were ` +
            `[${keys}]. The confirmed §9b shape is {accountNumber, status, message} — see ` +
            `docs/9psb-tier2-lifecycle.md. NO customer was promoted and no tier was inferred. ` +
            `If this is firing, every approval in this shape is being lost: compare the payload ` +
            `against the doc, widen resolveUpgradeFields, or ask 9PSB what changed.`,
        }).catch(() => {});
      }

      return {
        kind: "account_upgrade",
        // The doc gives no dedicated notification id for upgrades, so key
        // idempotency on account + status, which is stable across retries.
        providerRef:
          u.accountNumber && u.status
            ? `upgrade:${u.accountNumber}:${u.status}`
            : `upgrade:unreadable:${createHash("sha256")
                .update(JSON.stringify(b ?? {}))
                .digest("hex")
                .slice(0, 32)}`,
        accountNumber: u.accountNumber,
        upgradeStatus: u.status,
        upgradeMessage: u.message,
        raw: b,
      };
    }

    // ── REVERSAL of an outbound payout ─────────────────────────────────────
    // Money is coming back because a payout we sent failed. This must NOT credit
    // a wallet here: bank transfers are returned only via the admin-approved
    // refund workflow (flagTransferForRefund → approveTransferRefund), and
    // crediting in both places would pay the user twice.
    if (event === "reversal") {
      const externalRef =
        str(b.transaction?.externalreference) ?? str(b.transaction?.externalReference);
      // The narration embeds the original reference after the last "/", e.g.
      // "RVSL-Trf virtual test/DCB063302906562011000".
      const narration = str(b.narration) ?? "";
      const refFromNarration = narration.includes("/")
        ? str(narration.slice(narration.lastIndexOf("/") + 1))
        : undefined;

      return {
        kind: "reversal",
        // Idempotency key: the reversal is identified by the original payout ref.
        providerRef:
          externalRef ?? refFromNarration ?? str(b.orderref) ?? reversalFallbackRef(b),
        reversalOriginalRef: externalRef ?? refFromNarration ?? str(b.orderref),
        merchantRef: externalRef,
        accountNumber: str(b.accountnumber) ?? str(b.customer?.account?.number),
        amount: str(b.order?.amountpaid) ?? str(b.order?.amount) ?? str(b.amount),
        currency: str(b.order?.currency) ?? "NGN",
        senderName: str(b.customer?.account?.sendername),
        senderBank: str(b.sourcebank) ?? str(b.customer?.account?.senderbankname),
        merchant: str(b.merchant),
        narration,
        raw: b,
      };
    }

    // ── §9a INFLOW / TRANSFER ──────────────────────────────────────────────
    if (event === "transfer") {
      const isLong = !!(b.transaction || b.order || b.customer);

      if (isLong) {
        const acct = b.customer?.account ?? {};
        // §15 note: for LONG format the sessionID equivalent is externalreference.
        const externalRef =
          str(b.transaction?.externalreference) ?? str(b.transaction?.externalReference);

        return {
          kind: "bank_credit",
          /*
           * A digest rather than `""` when 9PSB name no reference.
           *
           * The empty string was falsy, so `handleInboundWebhook` read a REAL INinflow as
           * "nothing to key on, nothing to do", acked it `200` and dropped it — no credit, no
           * quarantine, no alert. See `unreferencedRef` for why a digest and not a timestamp.
           */
          providerRef: externalRef ?? str(b.orderref) ?? unreferencedRef("psb:long", b),
          merchantRef: externalRef,
          // LONG: destination is accountnumber (top level); sourceaccount is the debit account.
          accountNumber: str(b.accountnumber) ?? str(acct.number),
          amount: str(b.order?.amountpaid) ?? str(b.order?.amount) ?? str(b.amount),
          currency: str(b.order?.currency) ?? "NGN",
          senderName: str(acct.sendername),
          senderAccountNumber: str(acct.senderaccountnumber) ?? str(b.sourceaccount),
          senderBank: str(acct.senderbankname) ?? str(b.sourcebank) ?? str(acct.bank),
          merchant: str(b.merchant),
          narration: str(b.narration),
          raw: b,
        };
      }

      // SHORT format — flat lower-case keys.
      return {
        kind: "bank_credit",
        // §15: sessionID comes from the notification payload → nipsessionid.
        providerRef:
          str(b.nipsessionid) ??
          str(b.transactionref) ??
          str(b.orderref) ??
          unreferencedRef("psb:short", b),
        merchantRef: str(b.transactionref),
        // NOTE: the doc spells this "accountnumbser" (their typo). Accept both.
        accountNumber: str(b.accountnumbser) ?? str(b.accountnumber),
        amount: str(b.amount),
        currency: "NGN",
        senderName: str(b.sendername),
        senderAccountNumber: str(b.sourceaccount),
        senderBank: str(b.sourcebank),
        merchant: str(b.merchant),
        narration: str(b.narration),
        raw: b,
      };
    }

    /*
     * Unclassifiable. The question that decides what happens next is whether the
     * payload MENTIONS MONEY.
     *
     * If it does not, it is genuinely nothing to do: ack it and drop it.
     *
     * If it does, acking would be the most expensive mistake this file can make.
     * A 200 with their success shape tells 9PSB the notification landed and was
     * understood, so they stop retrying — and a credit we never applied is now
     * unrecoverable except by a customer complaining. This is not hypothetical:
     * the QR settlement payload is undocumented, so a money-bearing shape we
     * have never seen is a thing that can actually arrive. It is classified
     * `unrecognised` and the handler refuses to ack it.
     */
    const claimed =
      str(b.amount) ??
      str(b.order?.amountpaid) ??
      str(b.order?.amount) ??
      str(b.transaction?.amount);
    const claimedAmount = claimed === undefined ? NaN : Number(claimed);
    const mentionsMoney = Number.isFinite(claimedAmount) && claimedAmount > 0;

    if (mentionsMoney) {
      return {
        kind: "unrecognised",
        /*
         * A CONTENT HASH, not a timestamp.
         *
         * The old fallback used `unknown:${Date.now()}`, which changes on every
         * redelivery — so the same notification could never be recognised as one
         * it had already seen. That was harmless while these were all acked and
         * dropped. It stops being harmless the moment the ref is what dedupes a
         * retried money-bearing payload, so it is derived from the body instead.
         */
        providerRef:
          str(b.nipsessionid) ??
          str(b.transactionref) ??
          str(b.orderref) ??
          str(b.orderSn) ??
          `unknown:${createHash("sha256").update(JSON.stringify(b ?? {})).digest("hex").slice(0, 32)}`,
        // Recorded for the alert only. This figure is NOT provider-confirmed and
        // must never reach a wallet or a quarantine row on the strength of it.
        amount: claimed,
        accountNumber: str(b.accountnumber) ?? str(b.accountnumbser) ?? str(b.accountNumber),
        raw: b,
      };
    }

    /*
     * ── UPGRADE-SHAPED BUT INCOMPLETE — ALARM, DO NOT VANISH ────────────────────────
     *
     * We are about to return `ignored`, which the pipeline answers `200` with 9PSB's
     * success envelope. For a genuine no-op that is right. For a payload that carried an
     * account number OR a status but not both, it is the silent-loss path this file has
     * already been bitten by twice: 9PSB mark it delivered, never retry, and the customer
     * stays on Tier 1 with nothing recorded anywhere.
     *
     * It still returns `ignored` rather than `unrecognised`, deliberately. `unrecognised`
     * answers `503` so the provider retries — correct when money is on the table, wrong
     * here: an upgrade notification we cannot read will not become readable on the tenth
     * attempt, and refusing it would only convert a silent failure into a retry storm that
     * still loses the outcome. What is missing is not a retry, it is a HUMAN, so this
     * raises a high-severity finding naming the keys we actually received.
     *
     * The receipt row in `webhook_logs` (see handleInboundWebhook's `earlyRef`) records the
     * delivery itself, so the two together give the shape and the fact of arrival.
     */
    const partialUpgrade = resolveUpgradeFields(b);
    if (partialUpgrade.partial) {
      const keys = Object.keys((b ?? {}) as Record<string, unknown>).join(", ");
      console.error(
        `[9PSB Webhook] Upgrade-shaped payload could not be read — acking so 9PSB stop ` +
          `retrying, but NO tier was changed. keys=[${keys}] ` +
          `account=${partialUpgrade.accountNumber ?? "?"} status=${partialUpgrade.status ?? "?"}`,
      );
      void logSecurityEvent("kyc_upgrade_webhook_unparsed", {
        severity: "high",
        endpoint: "webhook:9psb:account-upgrade",
        details:
          `9PSB posted a payload that looks like a §9b account-upgrade notification but could ` +
          `not be read: it carried ${partialUpgrade.accountNumber ? "an account number" : "no account number"} ` +
          `and ${partialUpgrade.status ? "a status" : "no status"}. Top-level keys were [${keys}]. ` +
          `Expected the confirmed shape {accountNumber, status, message}. NO tier was changed and ` +
          `no customer was promoted. The delivery was acked 200 so 9PSB do not retry a shape that ` +
          `will not parse on the tenth attempt either — this needs a person to compare the payload ` +
          `against docs/9psb-tier2-lifecycle.md §9b and widen resolveUpgradeFields, or ask 9PSB what ` +
          `changed. Until then every approval in this shape is being lost.`,
      }).catch(() => {});
    }

    // Mentions no money — recognized request, genuinely nothing to do.
    return {
      kind: "ignored",
      providerRef:
        str(b.nipsessionid) ??
        str(b.orderref) ??
        `unknown:${createHash("sha256").update(JSON.stringify(b ?? {})).digest("hex").slice(0, 32)}`,
      raw: b,
    };
  }

  /**
   * §15 NOTIFICATION REQUERY — the doc explicitly instructs clients to call this
   * to confirm every inflow notification. This is the zero-trust gate: a valid
   * Basic Auth header proves the caller, not the money.
   */
  async confirm(evt: NormalizedInboundEvent): Promise<InboundConfirmation> {
    // Upgrades move no money — confirm via §6 upgrade_status instead.
    if (evt.kind === "account_upgrade") {
      if (!evt.accountNumber) return { confirmed: false, message: "no accountNumber" };
      const res = await psb.upgradeStatus(evt.accountNumber);
      const envelopeOk =
        String(res?.status ?? "").toUpperCase() === "SUCCESS" ||
        String(res?.responseCode ?? "") === "00";
      // `confirmed` means "we successfully reached 9PSB and got an answer" — NOT
      // "the upgrade was approved". A decline is a real, confirmed outcome that
      // must be recorded; treating it as unconfirmed would silently drop it and
      // leave the user's KYC state stale forever.

      /*
       * The upgrade OUTCOME lives in `data.message`, not `data.status`.
       *
       * `data.status` describes the status REQUEST, and it reads "Successful" even
       * while the upgrade itself is pending. Real sandbox response for an account
       * with an unreviewed upgrade (2026-08-18, account 11000901xx):
       *
       *   { "status": "SUCCESS", "message": "Status request successful",
       *     "data": { "message": "Pending", "status": "Successful" } }
       *
       * This used to read `data.status` first, yielding "Successful" — and
       * `applyAccountUpgrade` counts "SUCCESSFUL" as an approval. So a webhook for a
       * still-pending upgrade granted Tier 2, set ninVerified and re-rated the
       * customer's compliance risk, while 9PSB had approved nothing. `data.message`
       * is the field that actually carries Pending / Completed / Declined — the same
       * field a failed status query uses to say "Previous status is: Completed".
       *
       * `data.status` is deliberately NOT consulted as a fallback: it can only
       * contribute the envelope's own success wording, which is exactly the value
       * that caused the false approval.
       */
      const reported =
        str((res as any)?.data?.upgradeStatus) ?? str((res as any)?.data?.message) ?? undefined;
      return {
        confirmed: envelopeOk,
        // Prefer the status from 9PSB's status API over the webhook body, which
        // is unverified input.
        upgradeStatus: reported ?? evt.upgradeStatus,
        message: res?.message,
        raw: res,
      };
    }

    /*
     * ── A REVERSAL IS PROVEN BY TSQ, NOT BY THE CALLBACK ─────────────────────
     *
     * This used to `return { confirmed: true }` unconditionally, on the reasoning that
     * a reversal is an outbound-payout event and "there is no inflow to requery". The
     * first half is true; the conclusion was not. There is no INFLOW to requery, but
     * there is very much a TRANSFER to requery — §8 `wallet_requery` (TSQ) is the
     * authority this codebase already treats as final for every other outbound
     * question, and `DisbursementResult` states the rule outright: "Only FAILED
     * authorises a reversal; only SUCCESS authorises completion."
     *
     * Without it, the only thing standing between an inbound HTTP request and a
     * customer being credited was Basic Auth — a single static shared credential, with
     * no signature, no timestamp and no nonce. Anyone holding it could name a payout
     * reference and have its value returned to the sender's wallet, including for a
     * payout that had already been delivered to the beneficiary. That is a double
     * spend: the money left to the beneficiary AND came back to the customer.
     *
     * Three outcomes, and the difference between them matters more than the happy path:
     *
     *   FAILED   → confirmed. The payout genuinely did not land, so returning the
     *              money is correct.
     *   SUCCESS  → NOT confirmed. 9PSB's own records say this payout succeeded, so a
     *              reversal claim contradicts them. Refusing is the whole point.
     *   PENDING/ → THROWN. Indeterminate is not "no". A thrown confirmation is recorded
     *   PROCESSING  as failed, which releases the idempotency ref and leaves the queue
     *              row replayable, so a genuine reversal whose TSQ has not caught up is
     *              retried rather than discarded. Returning `confirmed: false` here
     *              would settle it as `skipped` — terminal — and strand real money.
     */
    if (evt.kind === "reversal") {
      const originalRef = evt.reversalOriginalRef ?? evt.merchantRef;
      if (!originalRef) {
        /*
         * Nothing to requery against. Not thrown: no amount of retrying will make an
         * unreferenced payload referenceable, so this settles as unconfirmed and the
         * handler routes it to the unmatched-reversal exception for a human.
         */
        return {
          confirmed: false,
          message:
            "reversal names no original payout reference, so it cannot be verified by TSQ",
        };
      }

      /*
       * Deferred import, deliberately, and not a style preference.
       *
       * `psb-transfers` evaluates `waas.psbWaasEnabled` at module scope. Importing it at
       * the top of this file therefore runs that read whenever ANY test imports this
       * provider, and every existing suite that partially mocks `psb-waas` — the amount-trust,
       * unrecognised-money and meter-token suites among them — fails to load with
       * `No "psbWaasEnabled" export is defined on the mock`. Three passing suites broke on
       * the first attempt at exactly this.
       *
       * The alternative was to re-derive the TSQ verdict here from `mapDisbursementStatus`,
       * and that is the thing not to do: `getDisbursementStatus` carries the guard that an
       * ABSENT response code resolves to PENDING rather than FAILED, and FAILED is the only
       * status that authorises returning money. A local copy of that ladder is how an empty
       * envelope quietly becomes an authorised reversal.
       *
       * So the single source of truth is kept and the cost is paid where it belongs: inside
       * the one branch that needs it.
       */
      const transfers = await import("../psb-transfers");
      const tsq = await transfers.getDisbursementStatus(originalRef);

      if (tsq.status === "FAILED") {
        /*
         * Worded carefully, because `mapDisbursementStatus` returns FAILED for every code
         * that is not 00 / 09 / 96–99 / 68 — including 43 "transaction not found", and any
         * code 9PSB add later. So this is "did not confirm success and did not say pending",
         * not "9PSB's records state the payout failed", which is what an earlier draft of
         * this message claimed.
         *
         * Returning the money on that basis is still right, and it is the same judgement
         * the admin refund flow already makes on "provider had no record of the payout" —
         * and it cannot double-spend, because `flagTransferForRefund` requires a still-
         * pending transfer, so a delivered payout can never be reversed here. But an
         * operator reading this line deserves to know which of the two it actually was.
         */
        return {
          confirmed: true,
          message:
            `TSQ did not confirm success for payout ${originalRef} — treating as reversible ` +
            `(responseCode ${tsq.providerResponseCode || "none"}: ${tsq.providerMessage ?? "no message"})`,
          raw: tsq,
        };
      }

      if (tsq.status === "SUCCESS") {
        return {
          confirmed: false,
          message:
            `REFUSED: 9PSB's own TSQ reports payout ${originalRef} SUCCEEDED, so this reversal ` +
            `notification contradicts them. Nothing returned.`,
          raw: tsq,
        };
      }

      // PENDING / PROCESSING — ask again later rather than deciding now.
      throw new Error(
        `TSQ for payout ${originalRef} is not terminal (${tsq.status}, responseCode ` +
          `${tsq.providerResponseCode || "none"}) — a reversal cannot be actioned on an ` +
          "indeterminate status.",
      );
    }

    if (!evt.accountNumber || !evt.providerRef) {
      return { confirmed: false, message: "missing accountNumber or sessionID for requery" };
    }

    const res = await psb.notificationRequery(evt.accountNumber, evt.providerRef);

    // Generic 9PSB envelope: { status, responseCode, message, data }.
    // Per doc §1, "00" is the only unambiguous success code.
    const status = String(res?.status ?? "").toUpperCase();
    const code = String(res?.responseCode ?? (res as any)?.data?.responseCode ?? "");
    const d: any = (res as any)?.data ?? {};
    const envelopeOk = code === "00" || status === "SUCCESS";

    const amount = str(d.amount) ?? str(d.amountpaid) ?? str(d.transactionAmount);

    /*
     * An envelope is not a confirmation.
     *
     * `confirmed` used to be `code === "00" || status === "SUCCESS"` and nothing
     * else — so a success envelope carrying an empty `data`, or describing some
     * other transfer entirely, confirmed the credit. Nothing required the response
     * to be ABOUT the event we are crediting. Flutterwave's provider does require
     * that (it refuses a body pairing one transaction's id with another's tx_ref);
     * this one did not.
     *
     * Two additions, both fail-closed:
     *
     *   1. The response must actually price the transfer. Without an amount there
     *      is nothing to credit — and the generic handler used to fall back to the
     *      webhook body's figure at that point, which is how a caller holding the
     *      Basic Auth credential could name their own amount.
     *
     *   2. Where 9PSB echoes a session id or destination account, it must match the
     *      one we asked about. When it echoes neither we cannot cross-check, so the
     *      amount requirement above is what carries the weight.
     */
    const echoedSession =
      str(d.sessionId) ?? str(d.sessionID) ?? str(d.nipsessionid) ??
      str(d.transactionref) ?? str(d.externalreference) ?? str(d.externalReference);
    const echoedAccount =
      str(d.accountNumber) ?? str(d.accountnumber) ?? str(d.accountnumbser);

    if (echoedSession && evt.providerRef && echoedSession !== evt.providerRef) {
      return {
        confirmed: false,
        message: `requery describes session ${echoedSession}, not ${evt.providerRef}`,
        raw: res,
      };
    }
    if (echoedAccount && evt.accountNumber && echoedAccount !== evt.accountNumber) {
      return {
        confirmed: false,
        message: `requery describes account ${echoedAccount}, not ${evt.accountNumber}`,
        raw: res,
      };
    }
    if (envelopeOk && !amount) {
      return {
        confirmed: false,
        message: "requery returned a success envelope with no amount — cannot price this inflow",
        raw: res,
      };
    }

    return {
      confirmed: envelopeOk,
      // The provider's number. The generic handler credits only this.
      amount,
      message: res?.message,
      raw: res,
    };
  }

  /**
   * §9 — exact ack body. Deviating from this makes 9PSB treat the delivery as
   * failed and retry up to 10 times (WaaS v3.1 §9 raised this from 5).
   */
  ack(): Record<string, unknown> {
    // Copied verbatim from 9PSB's integration guide, which states
    // "This is what we are expecting from you":
    //   { "success": true, "status": "success", "code": "00", "message": "Acknowledged" }
    // Note `status` is LOWERCASE here. The v3 PDF showed "SUCCESS"; where the two
    // disagree the integration guide wins, since it is what their team sent for
    // this specific integration. If their check is a strict string compare, the
    // wrong case makes them treat every delivery as failed and retry 5 times.
    return {
      success: true,
      status: "success",
      code: "00",
      message: "Acknowledged",
    };
  }
}
