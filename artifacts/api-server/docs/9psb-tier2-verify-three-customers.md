# 9PSB say three customers are now Tier 2 — how to verify and settle it

9PSB have told us they have upgraded **Fan Bas**, **Godson Chukwuemeka** and **Lord Xally** to
Tier 2. This is the checklist for confirming that against both sides and closing any gap.

**Nothing in this document is a measurement.** It could not be taken from the sandbox this was
written in: there is no production `DATABASE_URL` and no `PSB_WAAS_*` credential here. Everything
below is either quoted from committed evidence (dated) or a command for somebody with production
access to run. Treat the "expected" column as a hypothesis to test, not a finding.

## 1. Who these three are

Two of them appear in `docs/9psb-tier2-wallet-numbers.md`, measured **13 September** against 9PSB's
own API with production credentials. The third has to be resolved by name.

| Customer | Wallet | Our tier (13 Sep) | 9PSB `wallet_enquiry` (13 Sep) | 9PSB `upgrade_status` (13 Sep) |
| --- | --- | --- | --- | --- |
| Fan Bas — registered as "Fan Base", holds `PULSEPAY/BASE FAN` | `1100090640` | 3 | `tier: 1` | `Pending` |
| Lord Xally — `PULSEPAY/LORD XALLY` | `1100095030` | 2 | `tier: 1` | `Pending` |
| Godson Chukwuemeka | **not in that table** — see below | unknown | unknown | unknown |

Godson Chukwuemeka appears in `docs/9psb-reply-2026-09-14.md` as the `accountName` on a Tier 2
submission payload. **His wallet number is not recorded there**, so resolve it first with query A
before anything else — do not assume it is one of the five in the table.

> **Outstanding manual refund — carry this forward.** The same customer is behind a stuck ₦1,050
> debit: transaction `146`, wallet `9`, 9 September. The wallet was debited and the transfer never
> reached the provider, because the disbursement was sent without a beneficiary name.
>
> The CAUSE is fixed — `psb-transfers.ts` now threads the resolved `accountName` through as
> `destinationAccountName`, and `external-transfer-beneficiary-name.test.ts` holds it there. The
> DEBIT is not. It will never self-heal: the reconciler deliberately never auto-refunds a transfer
> it cannot prove failed, and the provider has no record of the reference because the request was
> refused before the transaction existed. It needs a manual refund.
>
> Recorded here rather than in a handover document so the obligation outlives the investigation
> that found it.

Two things to carry into this: on 13 September **9PSB held all five of these wallets at `tier: 1`**
while we held two of them at 2 and 3, and their own two status endpoints contradicted each other
(`upgrade_status` said `Pending`, `get_request_status` said "No Request Exists with this
AccountNumber"). If 9PSB are now saying Tier 2, that is a change on their side and it is the first
thing to confirm rather than assume.

## 2. Queries to run against production

### A. Resolve all three to a user id, wallet and current KYC state

```sql
SELECT u.id,
       u.first_name, u.last_name,
       u.kyc_tier,
       u.identity_status,
       u.nin_verified,
       u.identity_pending_since,
       u.kyc_rejection_reason,
       va.account_number,
       va.provider,
       va.provider_tier          -- the tier 9PSB reported, mirrored from wallet_enquiry
  FROM users u
  LEFT JOIN virtual_accounts va ON va.user_id = u.id AND va.provider = 'psb'
 WHERE u.first_name || ' ' || u.last_name ILIKE ANY (ARRAY['%fan%bas%', '%godson%', '%xally%'])
    OR va.account_number IN ('1100090640', '1100095030');
```

### B. Did an upgrade notification ever arrive for these wallets?

```sql
SELECT provider, event_ref, event_type, status, processed_at
  FROM webhook_logs
 WHERE event_ref LIKE '%1100090640%'
    OR event_ref LIKE '%1100095030%'
    OR event_type = 'account_upgrade'
 ORDER BY processed_at DESC;
```

> **Read this one carefully.** Before the fix in commit `e468886d`, a rejected or unreadable upgrade
> delivery wrote **no row here at all** — the receipt was only written for payloads carrying an
> inflow reference, and an upgrade body carries none. So **an empty result for any period before
> that deploy proves nothing.** After it, every delivery is recorded whatever its shape or outcome.

### C. Has anything been alarmed for them?

```sql
SELECT type, severity, user_id, endpoint, left(details, 300) AS details, created_at
  FROM security_events
 WHERE type IN ('kyc_upgrade_status_disagreement',   -- webhook said approved, their API said Pending
                'kyc_upgrade_status_unrecognised',   -- approval wording we do not recognise
                'kyc_upgrade_webhook_unparsed',      -- upgrade payload we could not read (new)
                'kyc_upgrade_stuck_pending',         -- waiting too long
                'webhook_signature_fail')            -- deliveries we refused
 ORDER BY created_at DESC
 LIMIT 50;
```

`kyc_upgrade_status_disagreement` is the one to hope for: it means the notification **did** arrive
and was refused only because their status API had not caught up. Its details name the account.

### D. Ask 9PSB directly, per wallet

```bash
# Substitute each account number. Requires production PSB_WAAS_* credentials.
curl -sS -X POST "$PSB_BASE_URL/waas/api/v1/upgrade_status" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"accountNumber":"1100090640"}'

curl -sS -X POST "$PSB_BASE_URL/waas/api/v1/wallet_enquiry" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"accountNumber":"1100090640"}'
```

The field that carries the outcome is **`data.message`** (`Pending` / `Completed` / `Declined`), not
`data.status` — `data.status` reads "Successful" about the *status request itself* even while the
upgrade is pending. Reading the wrong one caused a false approval once already; see the docblock in
`src/webhooks/PsbInboundWebhook.ts`.

## 3. What will settle itself, and what will not

**Self-healing.** If `upgrade_status` now returns `Completed` **and** the customer's
`identity_status` is still `'PENDING'`, the hourly `kyc-upgrade-reconcile` cron will promote them on
its own — same `classifyUpgradeStatus` and same `applyAccountUpgrade` as the webhook path, so
`kyc_tier`, `nin_verified`, `identity_status` and the card KYC sync are all set correctly. Nothing to
do but confirm.

**NOT self-healing — the case that applies to these three.** The reconciler's candidate query
requires `u.identity_status = 'PENDING'` (`src/kycUpgradeReconciler.ts`). A customer already promoted
by `PATCH /api/admin/users/:userId/kyc` has had `identity_status` set to `'VERIFIED'` by that route,
so **they are permanently outside the reconciler's reach.** Given we held Fan Bas at tier 3 and Lord
Xally at tier 2 while 9PSB held both at tier 1, an override is the likely explanation for at least
one of them — query A settles it.

For anyone in that state there is a specific loose end: **the admin override sets `identity_status`
but never `nin_verified`.** That is not cosmetic, because `nin_verified` is read by:

- `src/biometrics/FacialVerificationService.ts` — as an identity anchor for facial verification;
- `src/cards/kycSync.ts` (`mapIdType`) — to decide the `documentType` sent to the card issuer, so an
  unset flag can mean no document type is sent at all;
- `src/compliance.ts` — in the risk rating.

So an overridden customer can sit at Tier 2 or 3 with `nin_verified = false`, and nothing will ever
correct it. If query A shows that, fix the flag explicitly rather than re-running the override —
and only once query D has confirmed 9PSB really did approve, because `nin_verified` is a claim that
an identity was checked.

## 4. Order of work

1. Query **A** — resolve all three, especially Godson's wallet number.
2. Query **D** for each wallet — get 9PSB's current answer. **This is the gate.** Do not change a
   tier on the strength of a verbal report; `upgrade_status` is the authority the code uses and it
   should be the authority here.
3. Query **B** and **C** — did a notification arrive, and was anything alarmed. This also tells us
   whether the four fixes in `e468886d` are working in production.
4. Settle the gap, if any:
   - still `'PENDING'` and 9PSB say `Completed` → let the cron do it, or run one pass; **do not
     hand-edit.**
   - already promoted → verify `nin_verified` and correct it if false.
   - 9PSB still say `Pending` → **stop.** Their API contradicts what they have told us, and that is
     the open question in `docs/9psb-reply-2026-09-14.md`. Raise it with them; do not grant Tier 2
     to make the report true.
5. Record what 9PSB answered in `docs/9psb-tier2-wallet-numbers.md`, replacing the 13 September
   measurement.

## 5. The one thing not to do

Do not raise these three to Tier 2 because 9PSB said so in a message. Tier 2 lifts transfer and
balance caps (₦50k → ₦100k per transfer, ₦300k → ₦500k held) and unlocks USD card issuance. The
whole reason the webhook path cross-checks `upgrade_status` before promoting is that a claim of
approval is not the same as an approval on the provider's record. A verbal report is weaker evidence
than the webhook body we already refuse to act on alone.

Confirm with query D first. If it disagrees with what they have told us, that disagreement is the
finding.
