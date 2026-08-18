# Replacing Web Push with Expo push — proposed scope

Status: **proposal, nothing implemented.** Written for review before any code changes,
specifically before the Allawee webhook is touched.

## What exists today

| Piece | Location | Fate |
|---|---|---|
| `web-push` + VAPID bootstrap | `routes.ts:140–172` | delete |
| `sendWebPush()` — the entire send abstraction | `routes.ts:175–181` | delete |
| `push_subscriptions` table `{endpoint,p256dh,auth}` | `schema.ts:1019–1027` | drop |
| 4 `IStorage` push methods | `storage.ts:165–168`, impls `1049–1069` | replace |
| `GET /api/push/vapid-key` | `routes.ts:11400` | delete |
| `POST /api/push/subscribe` | `routes.ts:11405` | delete |
| `DELETE /api/push/unsubscribe` | `routes.ts:11415` | delete |
| Card-spend trigger | `routes.ts:4971–4981` | rewrite |
| Card-status trigger (in-app only) | `routes.ts:4903–4908` | rewrite |
| Wallet-funded trigger (in-app only) | `routes.ts:7222` | rewrite |
| Admin broadcast | `routes.ts:11181–11190` | rewrite |
| Account-deletion sweep | `routes.ts:2254` | repoint |
| `vapidConfigured` in admin diag | `routes.ts:492` | replace |
| `pushNotifications` capability | `readiness.ts:125, 173, 283` | replace |
| Browser service-worker registration | `pulsepay-web/src/CustomerApp.tsx:800–820` | delete |
| `sw.js` push + notificationclick handlers | `pulsepay-web/public/sw.js` | delete |
| `/api/push/subscribe` in bundle allowlist | `pulsepay-web/src/__tests__/bundle-separation.test.ts:113` | update |

Three existing defects this replaces rather than inherits:

1. `sendWebPush` cleans up dead subscriptions with
   `storage.deletePushSubscription("", sub.endpoint)` — an empty user id, against a
   query filtering `WHERE user_id = '' AND endpoint = ...`. **The 410 cleanup has
   never deleted anything.**
2. With no VAPID keys the server generates ephemeral ones per boot, so every stored
   subscription is invalidated on every deploy.
3. The card-spend site writes two differently-worded messages for one event — "…
   deducted from your USD card" in-app, "… charged —" in the push.

### Consequence to accept explicitly

Removing Web Push means **browser push notifications stop working for web users.**
In-app notifications (`GET /api/notifications`) are unaffected on every platform;
only the browser banner goes away. Confirmed acceptable — the web implementation is
a test scaffold.

## Architecture

One entry point, an outbox, and a worker.

```
trigger site  ──▶  notifyUser()  ──▶  [ notifications row ]      (in-app, immediate)
                        │
                        └──────────▶  [ push_outbox row ]        (dedupe_key UNIQUE)
                                            │
                    scheduleCronJob ──▶  worker.drain()
                                            │  ≤100 msgs/request
                                            ▼
                                     Expo /push/send  ──▶ tickets
                                            │
                                     [ push_receipts ]
                                            │  ≥15 min later, ≤1000 ids/request
                                            ▼
                                   Expo /push/getReceipts ──▶ receipts
                                            │
                                            ▼
                                   disable dead tokens
```

### Why an outbox rather than a direct send

It is the single change that satisfies four of the stated requirements at once:

- **A notification failure cannot fail a financial transaction.** The trigger does one
  INSERT and nothing else. No HTTP call, no provider latency, no transaction held open
  while Expo is slow.
- **No duplicate notifications.** `dedupe_key` is UNIQUE. A replayed webhook, a
  double-invoked handler, or a retry cannot enqueue the same logical event twice.
- **Retry survives a restart.** Today's `.catch(() => {})` loses the send if the
  process restarts mid-flight — on Railway, that is every deploy. `status` +
  `attempts` + `next_attempt_at` are durable.
- **Errors are inspectable.** `last_error` on the row, rather than a swallowed
  rejection.

The cost is one table and one cron job. `scheduleCronJob` in `cron-utils.ts` already
provides the timeout guard and error isolation, so the worker is a function, not
infrastructure.

### The two-phase Expo protocol — the part that is easy to get wrong

Expo push is asynchronous in two stages, and this is the crux of handling expired
tokens:

1. `POST https://exp.host/--/api/v2/push/send` returns a **ticket** per message.
2. `POST https://exp.host/--/api/v2/push/getReceipts` later returns a **receipt** per
   ticket.

**`DeviceNotRegistered` usually arrives in the receipt, not the ticket.** A ticket can
report `ok` and the receipt fifteen minutes later report `DeviceNotRegistered`. So a
cleanup that only reads tickets misses most dead tokens, and the table fills with
addresses that will never be reachable. Receipt polling is therefore mandatory, not
polish — it is the only correct way to satisfy "handles invalid/expired tokens".

Error taxonomy, as a pure function so it can be tested exhaustively:

| Code | Arrives in | Action |
|---|---|---|
| `DeviceNotRegistered` | ticket or receipt | disable that token, permanently |
| `MessageTooBig` | ticket | abandon; also truncate defensively before sending |
| `MessageRateExceeded` | ticket | retry with backoff |
| `MismatchSenderId` | ticket or receipt | **do not touch the token** — our FCM config is wrong |
| `InvalidCredentials` | ticket or receipt | **do not touch the token** — our credentials are wrong |
| HTTP 429 / 5xx / network | — | retry with backoff |
| HTTP 4xx (other) | — | abandon, do not retry |

The `MismatchSenderId` / `InvalidCredentials` rows are the trap worth naming: both are
server misconfiguration reported per-message, and treating them like
`DeviceNotRegistered` would **delete every token in the database on the first send
after a bad deploy**. That failure is unrecoverable without every customer reopening
the app, so the distinction is load-bearing rather than tidiness.

### No new dependency

`p-limit` and `p-retry` are already dependencies of api-server, and Node 22 has native
`fetch`. `expo-server-sdk@7.1.0` would add `undici@^7`, `promise-limit` and
`promise-retry` to provide chunking and retry we already have primitives for, and its
internals are harder to unit test than a small client we own.

Proposal: **implement the protocol directly**, roughly 150 lines, respecting the
documented limits (≤100 messages per send, ≤1000 ticket ids per receipts call). This
is a reversible call — say so and I will use the SDK instead.

`EXPO_ACCESS_TOKEN` is optional for sending but should be set: without it, anyone who
learns a push token can send to it. Treated as a configured/unconfigured capability in
`readiness.ts`, matching how email and SMS are reported.

## Migration

New file `src/migrate_push_devices.ts`, following `migrate_statement_verification.ts`:
exported `CREATE_TABLE_SQL` + `INDEXES_SQL` constants, idempotent, `pool.query`.
Registered in `app.ts` alongside the others. **Non-fatal** — push is not a money path,
so it must not join the four migrations that refuse to boot.

```sql
CREATE TABLE IF NOT EXISTS push_devices (
  id            serial PRIMARY KEY,
  user_id       varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token         text NOT NULL,
  platform      varchar(16) NOT NULL,          -- 'ios' | 'android'
  device_id     text,                          -- client install id, diagnostics
  disabled_at   timestamp,                     -- set on DeviceNotRegistered
  disabled_reason varchar(48),
  last_seen_at  timestamp NOT NULL DEFAULT now(),
  created_at    timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_devices_token ON push_devices (token);
CREATE INDEX IF NOT EXISTS idx_push_devices_user_live
  ON push_devices (user_id) WHERE disabled_at IS NULL;

CREATE TABLE IF NOT EXISTS push_outbox (
  id              serial PRIMARY KEY,
  dedupe_key      text NOT NULL,
  user_id         varchar NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title           text NOT NULL,
  body            text NOT NULL,
  data            jsonb NOT NULL DEFAULT '{}',
  channel_id      varchar(32) NOT NULL DEFAULT 'general',
  status          varchar(16) NOT NULL DEFAULT 'pending',  -- pending|sent|failed|abandoned
  attempts        integer NOT NULL DEFAULT 0,
  next_attempt_at timestamp NOT NULL DEFAULT now(),
  last_error      text,
  created_at      timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_push_outbox_dedupe ON push_outbox (dedupe_key);
CREATE INDEX IF NOT EXISTS idx_push_outbox_due
  ON push_outbox (next_attempt_at) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS push_receipts (
  ticket_id   text PRIMARY KEY,
  outbox_id   integer NOT NULL REFERENCES push_outbox(id) ON DELETE CASCADE,
  token       text NOT NULL,
  created_at  timestamp NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_push_receipts_created ON push_receipts (created_at);
```

Then, as the last statement: `DROP TABLE IF EXISTS push_subscriptions;`

### Two schema decisions worth challenging

**`UNIQUE (token)`, not `UNIQUE (user_id, token)`.** An Expo token identifies one app
install, globally. If user A signs out and user B signs in on the same handset, Expo
issues the *same* token — so registration must **reassign** it with
`ON CONFLICT (token) DO UPDATE SET user_id = excluded.user_id`. Keyed per user
instead, the row for A would survive and **user B's handset would receive user A's
transaction alerts.** For a banking app that is a data-leak, not an annoyance.

**`disabled_at` rather than `DELETE`.** "Was this customer notified?" is a question
that gets asked after a dispute, and a deleted row cannot answer it. A device that
returns gets a new token anyway; a re-registration of a disabled token clears the
flag.

## Files

**New**

- `lib/db/src/schema/schema.ts` — add `pushDevices`, `pushOutbox`, `pushReceipts`; remove `pushSubscriptions` + its `PushSubscription` type
- `src/migrate_push_devices.ts`
- `src/notifications/config.ts` — getter-based, `EXPO_ACCESS_TOKEN`, mirroring `email/config.ts`
- `src/notifications/pushErrors.ts` — the taxonomy above, pure, no imports
- `src/notifications/expoPushClient.ts` — send + getReceipts, chunking, `p-retry`
- `src/notifications/notifyUser.ts` — the only entry point triggers call
- `src/notifications/worker.ts` — `drainOutbox()` + `pollReceipts()`
- `src/notifications/__tests__/` — four suites

**Modified**

- `src/routes/routes.ts` — remove the `web-push` import, the VAPID block (140–172), `sendWebPush` (175–181); rewrite 4 trigger sites; replace 3 endpoints with 2; repoint the deletion sweep (2254) and admin diag (492)
- `src/storage.ts` — replace the 4 push methods with `savePushDevice`, `getLivePushTokens`, `getAllLivePushTokens`, `disablePushDevice`, `deletePushDevice`
- `src/readiness.ts` — capability `VAPID_*` → `EXPO_ACCESS_TOKEN`; rename the `vapidConfigured` flag
- `src/app.ts` — register the migration; `scheduleCronJob` the worker
- `artifacts/api-server/package.json` — drop `web-push` and `@types/web-push`
- `artifacts/pulsepay-web/src/CustomerApp.tsx` — remove 800–820
- `artifacts/pulsepay-web/public/sw.js` — remove both handlers (delete the file if nothing else uses it)
- `artifacts/pulsepay-web/src/__tests__/bundle-separation.test.ts` — drop `/api/push/subscribe` from the allowlist

**Endpoints**

Removed: `GET /api/push/vapid-key`, `POST /api/push/subscribe`, `DELETE /api/push/unsubscribe`.
Added: `POST /api/push/expo-token` `{ token, platform, deviceId }`, `DELETE /api/push/expo-token` `{ token }`.

The mobile client already posts to `POST /api/push/expo-token` with exactly that body,
so **no mobile change is required** for registration to start working.

One mobile change is worth making: `AuthContext.logout` should call
`DELETE /api/push/expo-token`. Without it a signed-out handset stays attached until
someone signs in again and the `ON CONFLICT` reassigns it.

## The Allawee webhook — exact change

This is the only money-path edit. Nothing above or before it moves.

**Now** (`routes.ts:4971–4981`):

```ts
storage.createNotification({
  userId: card.userId,
  title: "Card Spend 💳",
  body: `${spendLabel} deducted from your ${currency} card. ${description}`,
  type: "alert",
}).catch(() => {});
storage.getPushSubscriptions(card.userId).then((subs) => {
  subs.forEach((sub) => sendWebPush(sub, { title: "Card Spend 💳", body: `${spendLabel} charged — ${description}`, url: "/cards" }));
}).catch(() => {});
```

**Proposed:**

```ts
void notifyUser({
  userId: card.userId,
  title: "Card Spend 💳",
  body: `${spendLabel} deducted from your ${currency} card. ${description}`,
  type: "alert",
  channelId: "transactions",
  data: { url: "/cards" },
  dedupeKey: `card-spend:${eventKey}`,
});
```

Every property that matters, and why:

- **Position is unchanged.** It stays after the `card_webhook_events` INSERT (the
  existing idempotency gate, ~4944), and after `updateVirtualCard` and the
  `cardTransactions` INSERT. A replayed webhook returns at ~4950 and never reaches
  this line. The money operations complete first and do not depend on it.
- **`dedupeKey` derives from `eventKey`**, which is already the webhook's idempotency
  key (provider reference when present, otherwise a stable event fingerprint). So
  duplicate suppression is enforced twice, independently: by
  `card_webhook_events` and again by `UNIQUE (push_outbox.dedupe_key)`.
- **`notifyUser` never throws.** It catches internally and returns void; the `void`
  operator states at the call site that nothing is awaited. It performs no HTTP and
  opens no transaction.
- **Not inside a DB transaction.** It cannot hold a lock, extend one, or abort
  anything. It is called after the writes above have committed.
- **One call, one wording.** Replaces two calls whose bodies disagreed.

### The tradeoff being chosen, stated plainly

The outbox INSERT is deliberately **outside** the money transaction.

- Inside, it would be atomic — a notification exists if and only if money moved — but
  a failure inserting the notification would roll back the debit.
- Outside, the debit can commit and the enqueue can fail, so a notification can be
  missed.

The requirement is explicit that a notification failure must not fail a financial
transaction, so: outside, best-effort. **A missed notification is possible, and is
preferred over a failed debit.** The `card_webhook_events` gate means a provider retry
will not double-send.

The same treatment applies to the other three sites:

| Site | Change |
|---|---|
| `4903` card status | `createNotification` → `notifyUser`, `channelId: "security"`, `dedupeKey: card-status:${statusCardId}:${patch.status}` — gains push, which it never had |
| `7222` wallet funded | `createNotification` → `notifyUser`, `channelId: "transactions"`, dedupe on the funding reference — gains push |
| `11181–11190` admin broadcast | one `notifyUser` per user; drops the unbounded `getAllPushSubscriptions` fan-out in favour of the worker's `p-limit` batching |

## Tests

| Suite | Covers |
|---|---|
| `pushErrors.test.ts` | full taxonomy; specifically that `MismatchSenderId` and `InvalidCredentials` do **not** disable a token, and `DeviceNotRegistered` does, from either a ticket or a receipt |
| `expoPushClient.test.ts` | chunking at 100 and 1000 boundaries; retry on 429/5xx; no retry on 4xx; malformed response tolerated; `EXPO_ACCESS_TOKEN` sent when present and omitted when not |
| `notifyUser.test.ts` | a duplicate `dedupeKey` produces one row; a storage failure returns rather than throws; the in-app row is written even when the outbox insert fails |
| `worker.test.ts` | ticket → receipt → token disabled; backoff schedule; abandon after N attempts; a disabled token is excluded from the next send |
| `migrate_push_devices.test.ts` | idempotent when run twice; `ON CONFLICT (token)` reassigns `user_id` rather than duplicating — the user-B-gets-user-A's-alerts case |
| webhook regression | a replayed `card.debit` enqueues exactly one outbox row; a forced `notifyUser` failure leaves the card balance and `card_transactions` row correct |

Existing suites to re-run: api-server 1809 tests, and `bundle-separation.test.ts`
whose allowlist changes.

## Open questions before I start

1. **`expo-server-sdk` or the hand-rolled client?** I recommend hand-rolled, given
   `p-limit` and `p-retry` are already present. Reversible either way.
2. **Drop `push_subscriptions` in the same migration**, or leave it orphaned for a
   release? Dropping is clean and you have said the data is test-only; leaving it is
   the reversible option.
3. **Receipt poll interval.** Expo asks for ≥15 minutes. Proposing a 30-minute cron
   and a 72-hour retention on `push_receipts`.
4. **Abandon threshold.** Proposing 5 attempts with exponential backoff
   (1m, 5m, 25m, 2h, 10h), then `abandoned`.
5. **Should `logout` unregister the device?** I think yes, and it is a small mobile
   change.
