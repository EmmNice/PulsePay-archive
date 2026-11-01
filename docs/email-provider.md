# Email provider configuration

PulsePay's support case system is not tied to an email vendor. Changing provider is
a configuration change and a redeploy — no code edit, no schema migration, no
ticket migration.

## Architecture

```
PulsePay Support  (support/TicketService.ts, support/notify.ts, support/inboundEmail.ts)
        │              knows about cases, references, SLAs, notifications
        │              knows NOTHING about any email vendor
        ▼
Email Provider port  (email/types.ts — EmailProvider)
        │              send · verifyInbound · parseInbound · fetchInboundAttachment · ack
        ▼
  ┌─────────────────┬──────────────────────┐
  │ Resend          │ PulseAssist          │
  │ IMPLEMENTED     │ NOT YET IMPLEMENTED  │
  │ providers/      │ its API is not       │
  │ ResendProvider  │ published yet        │
  └─────────────────┴──────────────────────┘
```

Selection is `EMAIL_PROVIDER`. The registry (`email/registry.ts`) resolves it. If it
names a provider this build has no adapter for, email **stops and says so** — it
does not silently fall back to Resend, because a deployment that believes it has
switched while still sending through the old vendor is worse than one that plainly
stops.

### What lives where, and why

| Capability | Layer | Reason |
|---|---|---|
| send email | provider | vendor-specific transport |
| receive inbound webhook | provider | vendor-specific payload + signature |
| identify provider message/event id | provider | vendor's own identifiers |
| normalise inbound to internal format | provider | the point of the boundary |
| attachments where supported | provider (`capabilities`) | vendors differ |
| **send ticket acknowledgement** | **domain** (`support/notify.ts`) | see below |
| **send ticket replies** | **domain** (`support/notify.ts`) | see below |
| **process customer replies** | **domain** (`support/inboundEmail.ts`) | see below |

The last three are deliberately **not** methods on the provider port. If they were,
every future provider would have to reimplement PulsePay's acknowledgement copy, its
SLA wording and its reference formatting — and two providers would inevitably word
the same acknowledgement differently. That is the same coupling this boundary exists
to prevent, pointing the other way. The support layer composes the message from its
own templates and hands the courier a finished `OutboundEmail`.

## Current configuration (Resend)

```
EMAIL_PROVIDER=resend

RESEND_API_KEY=re_...
RESEND_WEBHOOK_SECRET=whsec_...
SUPPORT_EMAIL=support@pulsepay.com.ng
EMAIL_FROM=PulsePay <info@pulsepay.com.ng>
SUPPORT_ESCALATION_EMAIL=...        # optional; falls back to ADMIN_EMAIL
RESEND_BASE_URL=https://api.resend.com   # optional; override for a proxy or test
```

`EMAIL_PROVIDER` may be omitted — it defaults to `resend`, so an existing deployment
keeps working without setting a new variable.

## Two sender identities

PulsePay sends from two addresses, and the difference is not cosmetic.

| Kind of mail | From | Reply-To | Why |
| --- | --- | --- | --- |
| System events — debit and credit alerts, KYC decisions, card lifecycle, bill receipts | `no-reply@pulsepay.com.ng` | `support@pulsepay.com.ng` | Nothing to answer. A reply belongs in the ticket system, not in an alert thread. |
| Ticket correspondence — acknowledgements and agent replies | `EMAIL_FROM` (`info@…`) | `SUPPORT_EMAIL` | A conversation. The customer must be able to hit reply, and a thread headed `no-reply@` tells them not to. |

```
EMAIL_FROM_TRANSACTIONAL=PulsePay <no-reply@pulsepay.com.ng>   # optional; this is the default
EMAIL_REPLY_TO=support@pulsepay.com.ng                         # optional; falls back to SUPPORT_EMAIL
```

The transactional identity is the **default** in `sendEmail`, and the administrative
one is the opt-out (`support/notify.ts` passes `from` explicitly). That direction is
deliberate: a new alert added later inherits the right identity by doing nothing,
whereas the reverse arrangement fails silently every time an author forgets — the
email sends, looks correct, and lands in the support queue as an unexpected reply.

`EMAIL_FROM_TRANSACTIONAL` deliberately does **not** fall back to `EMAIL_FROM`. Every
existing deployment sets `EMAIL_FROM` to the support mailbox, so chaining the two
would leave system mail exactly where it was while appearing to have been moved.

Both addresses must be on a domain verified with the provider. Resend rejects an
unverified sender with `HTTP 403: domain is not verified`, which
`POST /api/admin/diag/email/self-test` returns verbatim.

## Environment separation

Nothing used to stand between a developer's laptop and a real customer's inbox: one
production variable copied into a `.env` was enough to mail live users. `EMAIL_DELIVERY_MODE`
is that control.

```
EMAIL_DELIVERY_MODE=live|sandbox        # optional; inferred from NODE_ENV when unset
EMAIL_SANDBOX_RECIPIENT=dev@pulsepay.com.ng
```

| Mode | Behaviour |
| --- | --- |
| `live` | Sends to the address on the message. Production only. |
| `sandbox` | Redirects every message to `EMAIL_SANDBOX_RECIPIENT`, prefixing the subject with `[sandbox → original@address]`. **Refuses to send at all** when that variable is unset. |
| `test` | The unit suite. Behaves as `live` because the transport is a stub — no mail can leave the process. |

When `EMAIL_DELIVERY_MODE` is unset the mode is inferred: `NODE_ENV=production` →
`live`, `NODE_ENV=test` → `test`, **anything else → `sandbox`**. An unrecognised
value is ignored rather than trusted, and an unrecognised `NODE_ENV` resolves to
`sandbox`, so the failure direction is always "did not send" rather than "mailed a
customer from a laptop".

**Staging must set `EMAIL_DELIVERY_MODE=sandbox` explicitly.** the platform sets
`NODE_ENV=production` on every deployment including staging, so inference alone would
classify a staging rehearsal as live and let it mail real customers.

A blocked send returns `skipped: "sandbox_blocked"` and is logged, but is *not*
recorded as a provider failure — the guard working is not an incident.
`POST /api/admin/diag/email/self-test` reports the active `deliveryMode`, because
"the key is valid and nothing was sent" is otherwise baffling.

`RESEND_API_KEY` alone enables **sending**. Receiving additionally requires
`RESEND_WEBHOOK_SECRET`, because an API key cannot verify an inbound signature and
treating it as if it could would mean accepting unauthenticated mail into the ticket
system.

### Inbound setup at Resend

1. Enable Receiving on the domain (a subdomain is recommended so it does not
   conflict with existing MX records) and add the MX record Resend supplies.
2. Add a webhook subscribed to the **`email.received`** event, pointing at:

   ```
   POST https://pulsepay.com.ng/api/webhooks/email/resend
   ```

3. Copy the signing secret (`whsec_...`) into `RESEND_WEBHOOK_SECRET`.
4. Set `SUPPORT_EMAIL` to the receiving address. It becomes the `Reply-To` on every
   support email, which is what makes a customer's reply come back to us.

Check it without sending mail:

```
GET /api/webhooks/email/resend/ping
→ { provider, known, active, inboundConfigured, supportsInbound }
```

## Switching to PulseAssist later

When PulseAssist's email API is published:

1. Add `email/providers/PulseAssistProvider.ts` implementing `EmailProvider`.
2. Add it to `PROVIDERS` in `email/registry.ts` and to `SUPPORTED_EMAIL_PROVIDERS`
   in `email/config.ts`.
3. Set the variables (task environment or `pulsepay/<env>/app`) and redeploy.

Expected variables — **these names are reserved, not verified.** No PulseAssist
endpoint, payload shape or signature scheme is implemented or guessed at anywhere in
this codebase, because the API does not exist yet:

```
EMAIL_PROVIDER=pulseassist

PULSEASSIST_EMAIL_API_URL=...
PULSEASSIST_EMAIL_API_KEY=...
PULSEASSIST_WEBHOOK_SECRET=...
SUPPORT_EMAIL=support@pulsepay.com.ng
```

Setting `EMAIL_PROVIDER=pulseassist` **today** disables email and reports:

> `EMAIL_PROVIDER="pulseassist" is announced but not implemented in this build. Its
> API is not published yet; no adapter exists. Set EMAIL_PROVIDER=resend until it is
> available.`

That is deliberate. It is visible in `/api/diag/readiness`, in the boot log and in
the security audit.

## What survives a provider change

No migration of the support database is required, ever. All of this is preserved
because none of it is provider-specific:

- tickets and their `PP-XXXXXX` references
- customer conversations and the full message thread
- the admin Support Center
- ticket statuses and the audit timeline
- customer history and SLA deadlines
- AI/human handover
- email conversation threading

The email columns on `support_ticket_messages` are named for the **channel**, not the
vendor:

| Column | Meaning |
|---|---|
| `channel` | `app` or `email` — how it travelled |
| `provider_message_id` | RFC-5322 Message-ID (inbound) / send id (outbound) |
| `email_provider` | which courier carried **this** message — audit only |
| `inbound_provider_event_id` | webhook event id; unique-indexed for idempotency |

A column called `resend_message_id` would have forced a rename, a migration and a
backfill the moment the provider changed. `email_provider` is never rewritten on
historic rows — an old thread keeps the name of the vendor that actually delivered
it, which is what keeps it auditable. There is a test asserting no column or index
name mentions any vendor.

### One deliberate exception: attachments

Inbound attachment **bytes** are not stored by PulsePay — only metadata plus the
provider's id. After a switch, attachments received via the previous provider are no
longer retrievable, and the admin endpoint says so explicitly rather than failing
generically:

> `This file was received via "resend", which is no longer the active email provider.
> It cannot be retrieved.`

This is a consequence of having no object store configured. A container's disk is
ephemeral — KYC uploads already vanish on redeploy — so copying attachment bytes to
local disk would manufacture a second silent data-loss bug. Once S3/R2 credentials
exist, attachments can be copied at receipt and this exception disappears.

## Security properties

- Inbound signatures are verified **before** the body is parsed, and fail **closed**
  when the signing secret is unset.
- Replay is bounded by a timestamp tolerance (5 minutes) and by a unique index on
  `inbound_provider_event_id`, so a retried webhook cannot duplicate a message even
  if two workers process it at once.
- A webhook for a provider that is not the active one is **refused** (409) and logged
  as a security event, so a decommissioned provider still holding a valid secret
  cannot keep injecting mail after cutover.
- Email content can never perform a financial action. An inbound email is anonymous,
  forgeable input with no session, no PIN and no device binding; the only thing it can
  do is become text on a case that a human then reads. It never resolves a case,
  triggers a refund, changes a limit or authenticates anyone.
- Provider credentials are read only inside the adapter and are never returned by any
  endpoint. Diagnostics report capability booleans and the provider name, never a key.
- Inbound attachments are served `Content-Disposition: attachment` with `nosniff`, to
  admins only, because they are unverified content from an anonymous sender.
