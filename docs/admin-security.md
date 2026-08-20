# Admin console security — what exists, and how to switch it on

Written for the person operating PulsePay, not for the person who wrote the code. Every
control below is in `main`. Two of them do nothing until you configure them, and one
cannot be fully verified from inside this repository — those are called out plainly.

Commits: `d1df56d` (referral controls), `771d8cc` (sessions), `745f16c` (audit),
`abd605b` (PII), `3877416` (RBAC), `d6c21b7` (IP allowlist), `b29b7cf` (dual control),
`39a6b58` (WebAuthn).

---

## 1. Referral programme: on/off and editable amounts

**Where:** admin console → Referrals tab (super-admin only).

The switch and the three amounts are `bank_controls` rows, written through the existing
validated, audited `PATCH /api/admin/controls/:key`:

| Key | Meaning | Default |
|---|---|---|
| `referral_enabled` | Is there a promotion at all | **ON** |
| `referral_cash_reward_ngn` | Paid to each side | 500 |
| `referral_funding_threshold_ngn` | Referee must fund at least this | 1,000 |
| `referral_cash_budget_cap_ngn` | Total promotional spend ceiling | 1,000,000 |

**Switching it OFF stops payment at two points, not one** — the milestone check and the
payout itself. Guarding only the payout would keep promising rewards in the app; guarding
only the milestone would leave an already-queued batch payable.

**Nothing is forfeited by a pause.** Referrals still record as `pending`, so switching
back ON resumes them. They are not rejected.

**Both sides must now qualify before either is paid.** Previously only the referee was
checked. The referrer must also be BVN-verified and not suspended. Because every other
trigger fires on the referee, `recheckReferralsForReferrer()` runs when a referrer
completes BVN, or referrals raised before their verification would strand forever.

The customer app is told the programme state (`programmeEnabled`), so it stops advertising
a reward that is switched off.

---

## 2. Admin sessions — 15 minutes, and bound to one client

Idle timeout is 15 minutes. The `pulse_admin_session` cookie carries the IP and a hash of
the User-Agent **inside the signed payload**, and the comparison happens in the one shared
reader that all six call sites use. The binding fields cannot be stripped or rewritten —
they are signed. `req.ip` is used rather than the left-most `X-Forwarded-For`, because the
proxy *appends* to that header, so its first element is whatever the caller chose to send.

**A changed browser always ends the session.** No legitimate session changes its
User-Agent mid-flight, so there is no cost to being absolute about it.

**A changed address depends on a mode**, and this needs explaining because the first
version of this control locked the operator out of their own console:

```
ADMIN_SESSION_IP_BINDING=strict   end the session when the address changes
ADMIN_SESSION_IP_BINDING=off      ignore the address entirely
(unset)                           default: allow it, record it
```

Terminating on any address change sounds right and is unusable on a mobile network:
carrier NAT hands a phone on 4G a new public address every few minutes, so the cycle was
sign in → work → get silently signed out → sign in again. The cookie was cleared each
time, so the console could not even explain itself; it just said to sign in through the
admin console, repeatedly.

The default now honours the session and records every address change as
`admin_session_ip_drift` at high severity. **What that gives up:** IP is the harder half
of the binding to forge — a stolen cookie can carry a copied User-Agent but not a copied
source address — so cookie theft replayed from elsewhere is now *recorded* rather than
*blocked*, and is caught instead by the 15-minute idle window, the User-Agent binding, and
the IP allowlist where enabled. That is a real reduction, and it is the price of the
console working on a phone.

**Set `strict` once your administrators are behind fixed corporate egress or a ZTNA
tunnel** — the same precondition §8's allowlist has. The two belong to one deployment
decision and should be switched on together.

`GET /api/admin/session` reports *why* it is refusing (`absent`, `invalid`, `ip_changed`,
`user_agent_changed`, `wrong_user`) plus `ipDrift`, so a bounced administrator can be
diagnosed instead of guessed at.

---

## 3. Audit trail — written by the framework, and immutable

`app.use("/api/admin", adminAuditTrail(...))` records every mutating admin request plus an
allowlist of disclosure-shaped reads. It is mounted **before** the admin gate, so refused
attempts are recorded too — those are usually the interesting ones.

`admin_audit_logs` and `admin_audit_trails` now have `BEFORE UPDATE OR DELETE` and
`BEFORE TRUNCATE` triggers. Before this, the schema comment said "immutable" and a plain
`DELETE FROM admin_audit_logs WHERE admin_id = '…'` succeeded.

**Not verified end to end:** forwarding to an external SIEM. The code is there and
env-gated:

```
ADMIN_AUDIT_SIEM_URL=https://your-collector/ingest
ADMIN_AUDIT_SIEM_TOKEN=…
```

Fire-and-forget with a 3-second timeout, so a slow collector cannot slow the console. I
have no collector to point it at, so **treat "streamed to SIEM" as unproven until you see
events arrive.** Until then the guarantee is "immutable in our database", which a
compromised super-admin with database access could still bypass — the whole reason the
requirement says *external*.

---

## 4. PII masked by default, revealing it is a recorded act

Phone numbers and account numbers are masked **on the server** in the admin user list, user
detail, pending transfers, pending refunds and support ticket detail. Client-side masking
was rejected: the value still crosses the network, and a test now asserts the browser
bundle contains no masking code.

To see a full number: `POST /api/admin/users/:userId/reveal-contact` with the admin's **own
password** and a reason. Returns phone and account number only. Logs `admin_pii_unmask`
(severity *medium* — one reveal is support work, two hundred in an afternoon is an
incident; paging on every lookup trains people to ignore alerts).

Email is deliberately **not** masked. An agent needs the domain, and a console that cannot
identify a customer is unusable.

---

## 5. Roles — least privilege

Five roles from one gate: Super, Finance, **Compliance (new)**, Support, Card.

Three things changed that you will notice:

1. **A bare `isAdmin` no longer satisfies the support or card role.** A role every admin
   already holds distinguishes nobody. **Operational consequence: staff holding only
   `isAdmin` lose those consoles until a super-admin grants the specific role** in the user
   detail panel → Role Permissions. Super-admins are unaffected.
2. **`ADMIN_USER_ID` no longer satisfies finance, compliance, support or card** — only
   super-admin, the recovery case it exists for. Every use is recorded
   (`admin_bootstrap_role_use`). Migrating yourself onto a database `isSuperAdmin` flag is
   what makes that event rare enough to alarm on.
3. **KYC/AML review moved off super-admin onto Compliance** (16 routes across
   `/compliance`, `/business`, `/fraud`), so reviewing documents no longer requires handing
   out the keys to everything.

Money movement requires Finance. `PATCH /transactions/:txId/status` and
`POST /transfers/:id/requery` both settle money and previously required no role at all.

---

## 6. Dual control (four eyes)

Three actions no longer take effect on one administrator's word:

| Action | Second pair of eyes |
|---|---|
| Manual balance adjustment | Finance admin (or super) |
| **Lifting** an account suspension | Any other admin |
| System transaction limit change | Super admin |

The first submission returns **202** and records a draft; a second administrator approves it
in the new **Approvals** tab; the original admin then submits it again to carry it out.

- The payload is fingerprinted, so approving "credit ₦100" cannot license "credit ₦10m".
- An approval is single-use, claimed by a conditional `UPDATE` before the handler runs, so
  two concurrent replays cannot both spend it. If the handler then fails, the approval is
  burnt and you draft again — the right trade when the alternative is a double credit.
- Nobody approves their own draft, **including a super-admin**.
- Drafts expire after 24 hours.

**Suspending** stays immediate — it protects the customer. So do the kill switches in
`bank_controls`: needing a colleague to switch off a leaking feature turns a safety control
into an outage.

---

## 7. WebAuthn / FIDO2 for admin sign-in

Enrol keys at admin console → Overview → **Your sign-in keys**. Available to every admin,
not just super-admins, because enforcement cannot be switched on until everyone is enrolled.

**Enrolling a passkey ends emailed-code sign-in for that account.** Both OTP routes refuse
a passkey holder. If both remained available, an attacker with a stolen password would
simply choose the phishable one.

Configure the relying party — a passkey is bound to one domain, and a mismatch fails
silently:

```
ADMIN_WEBAUTHN_RP_ID=admin.pulsepay.com.ng
ADMIN_WEBAUTHN_ORIGIN=https://admin.pulsepay.com.ng
```

Then, once **every** administrator holds a key, set the `admin_webauthn_required` control to
`true`. With it on, an admin with no passkey cannot complete a second factor at all — that
is the point, and it is why it defaults to off and why removing your last key is refused.

Admins hold several credentials (a security key and a laptop), so losing one is an
inconvenience rather than a lockout. Challenges are stored and single-use; user verification
is required (a plugged-in key alone is not enough); a regressed signature counter is
refused as the cloned-authenticator signal.

**Not verified:** a real ceremony. That needs an authenticator and a browser on the admin
host. The logic around the signature is tested; the signature itself is not.

---

## 8. Network admission for `/api/admin/*`

Off until you configure it:

```
ADMIN_IP_ALLOWLIST_ENABLED=true
ADMIN_ALLOWED_IPS=203.0.113.7,198.51.100.0/24,2001:db8::/32
```

- **Fails closed.** Enabled with an empty or unparseable list is a 503, not a silent
  no-op — a control that switches itself off when misconfigured misrepresents your posture.
- CIDR, v4 and v6. Host addresses are normalised (`203.0.113.37/24` behaves as you meant).
- Refuses with **404**, matching the admin gate: a 403 confirms an admin API is here.
- Mounted after the audit recorder, so refusals are recorded, and before the gate, so an
  unrecognised network never reaches a password.

**This is not "blocking public internet exposure completely."** It is application-layer
filtering: the API still listens on the public internet, and TLS is still terminated before
this runs. The requirement is met at the infrastructure layer — a private-only load
balancer, a WAF rule, or ZTNA in front — and this middleware is the in-application backstop
for when that is misconfigured. **You need to decide the ZTNA/VPN approach and give me the
egress ranges; I cannot provision that from here.**

Separately: the admin brute-force block keyed its counter on the left-most
`X-Forwarded-For`, so an attacker could present a fresh key on every attempt and never
accumulate a count. Fixed to `req.ip`.

---

## Recommended order to switch things on

1. Assign granular roles to existing staff (they lose support/card access until you do).
2. Set `ADMIN_WEBAUTHN_RP_ID` / `ADMIN_WEBAUTHN_ORIGIN`, then have every admin enrol a key
   **and a backup key**.
3. Set `admin_webauthn_required = true`.
4. Point `ADMIN_AUDIT_SIEM_URL` at a collector and **confirm events arrive**.
5. Decide the ZTNA/VPN egress, then set `ADMIN_ALLOWED_IPS` and enable the allowlist —
   and only then set `ADMIN_SESSION_IP_BINDING=strict` (§2).
6. Rotate the two Vercel tokens that were exposed in this session's transcript.

## What is verified, and how

| Claim | Evidence |
|---|---|
| Logic of every control above | 2,556 api-server tests, 381 web, 558 mobile — all passing |
| Types across the monorepo | `pnpm run typecheck` clean (5 projects) |
| The shipped server actually starts | `node build.mjs && node verify-bundle.mjs` reaches "Server listening" |
| Both web bundles build | `APP_TARGET=admin` and `APP_TARGET=customer` vite builds |
| IP allowlist resists header spoofing | 6 tests drive a real Express app with `trust proxy = 1` over a socket |
| SIEM delivery | **Not verified.** No collector available. |
| A real WebAuthn ceremony | **Not verified.** No authenticator or admin-host browser available. |
| Console appearance | **Not verified visually.** No browser rendered these screens. |
