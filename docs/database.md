# Database configuration

PostgreSQL on **AWS RDS**, accessed with `pg` (node-postgres) through Drizzle.

There is no Supabase in this project and never has been. If you are looking for a
"Supabase URL" to change, the variable you actually want is `DATABASE_URL`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | The connection string. |
| `PRIMARY_DATABASE_URL` | no | Legacy alias, takes precedence when set. |
| `DATABASE_CA_CERT` | **no — leave unset for RDS** | Certificate authority for a non-RDS server. The RDS authorities ship with the app. |
| `DATABASE_CA_CERT_PATH` | no | The same thing, read from a file. |
| `DATABASE_POOL_MAX` | no | Pool size per process. Defaults to 10. |

**Set only one of `DATABASE_URL` / `PRIMARY_DATABASE_URL`.** If both are set to
different values the process refuses to start, because the alternative is worse: half
the system would read one database while something else wrote to the other, silently.
A provider migration is exactly when this happens — the new URL gets added and the old
one is left behind.

## TLS

RDS **accepts unencrypted connections unless the `rds.force_ssl` parameter is set to
1.** This is the single most important difference from a provider that terminates TLS
for you. Without configuration, the database password and every customer's financial
data cross the network in plaintext, and nothing reports it.

The connection code therefore enables TLS by default rather than waiting for
`sslmode=require` in the URL. **For an RDS database this needs no configuration at all**
and you should expect `tls=verified · ca=bundled` in the boot log.

Node does not trust Amazon's RDS certificate authorities, because they are Amazon's own
private CAs rather than public web ones. So verification is impossible without supplying
them, and they are vendored in `artifacts/api-server/src/rds-ca-bundle.ts` — see
[why](#why-the-authorities-are-vendored) below.

The boot log reports the outcome as `tls=…` plus, when verified, `ca=…` naming the trust
anchor:

- **`tls=verified · ca=bundled`** — the normal state. Verified against the vendored
  Amazon authorities, with nothing configured.
- **`tls=verified · ca=DATABASE_CA_CERT+bundled`** — you supplied an authority for an RDS
  host, so it is trusted *in addition to* the bundled Amazon ones. See
  [why](#why-a-supplied-authority-is-added-rather-than-substituted).
- **`tls=verified · ca=DATABASE_CA_CERT`** — you supplied an authority for a host that is
  not RDS, so it is used alone. Amazon's certificates prove nothing about such a server.
- **`tls=unverified`** — encrypted against passive capture but not against interception.
  Only reachable for a **non-RDS** host with no CA supplied, since the bundled
  certificates prove nothing about anyone else's server. Warns loudly on every boot.
- **`tls=disabled`** — `sslmode=disable` in the URL. Honoured in development; in
  production it is overridden and TLS is used anyway.

Belt and braces: set `rds.force_ssl=1` in the RDS parameter group as well, so the
**server** rejects any plaintext connection regardless of what a client asks for. This
matters more if port 5432 is open to `0.0.0.0/0`.

### Why the authorities are vendored

Verification used to require pasting a PEM file into `DATABASE_CA_CERT`. That is a bad
thing for security to depend on, and it broke exactly as you would expect: the value
arrived with its newlines turned into the two characters `\n`, which several deployment
consoles and `.env` parsers do to a multi-line paste. Node built no trust anchors from
it and refused every connection with:

```
self-signed certificate in certificate chain
```

That message names neither the variable nor the mistake, and the certificate was fine.
Worse, the consequence was not a warning but a dead deployment: every connection failed,
so every startup migration failed, so the process exited before `/api/health` existed,
so the healthcheck failed and the platform kept serving the previous release. Nothing was
down and nothing alerted — the deploy simply had no effect.

Shipping the bundle removes the human step. Verified by execution against the live
endpoint: the vendored authorities handshake with `authorized=true` over TLSv1.3, while
Node's default trust store, a bundle whose newlines are literal `\n`, and an unrelated
certificate are each refused with `SELF_SIGNED_CERT_IN_CHAIN` — all three identical, which
is why the error never revealed which one it was.

A value that cannot be repaired is now **ignored with a warning** rather than being handed
to OpenSSL, and an obvious mangling is repaired: escaped newlines, wrapping quotes, and a
base64-encoded file.

A certificate failure is deliberately **not** retried without verification. An automatic
downgrade would let anyone able to present an untrusted certificate switch verification
off simply by failing it, which is the attack verification exists to prevent.

### Why a supplied authority is added rather than substituted

Repairing mangled values still left one way for `DATABASE_CA_CERT` to kill a deployment: a
certificate that is **perfectly valid but the wrong one**. Another region's bundle, an
authority left over from the previous provider, or an intermediate without its root all
parse cleanly, and then fail verification — refusing every connection and exiting before
the healthcheck can answer, which is the same outage by a different door.

So for an **RDS hostname** the bundled Amazon authorities are trusted in addition to
whatever was supplied. This is not the widening it looks like: the host is an RDS endpoint,
so those authorities are its legitimate issuers by definition, and trusting them for it
grants nothing that was not already true. For a non-RDS host the supplied authority is
used alone.

Verified against the live endpoint: another region's root **alone** is refused with
`SELF_SIGNED_CERT_IN_CHAIN` — the exact production error — and combined with the bundled
authorities the same handshake reports `authorized=true`.

Whether a block is a certificate is decided by OpenSSL rather than by its `BEGIN`/`END`
markers, and blocks that are not are dropped. One unparseable block in the concatenated
string would otherwise cost the entire list.

**The practical consequence: no value of `DATABASE_CA_CERT` can stop an RDS deployment.**

### Refreshing the bundle

AWS rotates these — the previous generation expired in 2024. The bundle is vendored rather
than fetched at boot, so refreshing it is a reviewable commit instead of a network
dependency in the startup path:

```bash
cd artifacts/api-server && node scripts/update-rds-ca-bundle.mjs
```

It writes the **global** bundle, not a regional one. The regional file is smaller, but
installing the wrong region fails in a way that reads like a broken certificate, and
moving the database between regions is exactly the change that would forget this file.

## Connection pool sizing

One pool per process, and the session store shares it. Two pools against the same
database previously exhausted connections and made session saves hang silently until
the container crashed.

This matters more on RDS than it did on Neon. An RDS instance has a hard
`max_connections` derived from its instance class, shared by every client. What must
hold is:

```
DATABASE_POOL_MAX × replicas  +  headroom for migrations and psql  <  max_connections
```

Neon's pooler absorbed overflow, so the number could be wrong without consequence. On
RDS, exceeding it fails new connections with `too many clients already`, which presents
as the whole API failing at once. Check the instance's limit:

```sql
show max_connections;
select count(*) from pg_stat_activity;
```

## Migrations

`drizzle-kit`, configured in `lib/db/drizzle.config.ts`, which reads `DATABASE_URL`
directly. Migrations count against `max_connections` like anything else, so avoid
running them while the pool is saturated.

## Diagnosing a connection: `db:doctor`

```bash
pnpm --filter @workspace/api-server db:doctor
```

It walks the stages in order and stops at the first failure, so the answer is
unambiguous:

```
config → DNS → TCP → TLS → auth → schema → capacity
```

This exists because a **connection** problem and a **schema** problem produce the same
symptom — a cascade of migration errors in the deploy log — and the fixes are completely
different: one is a security group, the other is a migration run.

Exit code is 0 when healthy and 1 for any diagnosed fault, so it can gate a deploy.

**Run it inside the deployment**, not just from a laptop:

```bash
# a one-off ECS task (pulsepay-<env>-migrate) with a command override
pnpm --filter @workspace/api-server db:doctor
```

Reachability from your machine proves nothing about reachability from the container, and
with a managed database that is usually the entire question.

What each verdict means:

| Verdict | Cause | Fix |
|---|---|---|
| not a parseable URL | password needs percent-encoding | see below |
| DNS cannot resolve | wrong endpoint | copy it from the RDS console |
| TCP **timeout** | firewall | security group inbound 5432; "Publicly accessible"; NACL |
| TCP refused | wrong port / instance not up | check port and instance state |
| `28P01` | wrong password | percent-encode `@ : / ? #` |
| `3D000` | database name wrong | check the path at the end of the URL |
| database is EMPTY | schema never loaded | `drizzle-kit push` or restore the dump |
| tables missing | partial restore | re-restore or `drizzle-kit push` |
| sequences at start value | restore dropped sequences | `setval()`, or re-restore including them |

It never prints the password.

## Percent-encoding the password

`pg-connection-string` parses the URL with `new URL(str, 'postgres://base')`. If that
throws, **no connection can be opened at all** and the process exits before
`/api/health` exists — so the deployment fails its healthcheck and the platform keeps the
previous container. Nothing is down and nothing alerts.

Exactly three characters in a password cause it. Established by running pg's own parser
against each candidate, not by reading the URL spec:

| Character | Encode as |
|---|---|
| `/` slash | `%2F` |
| `?` question mark | `%3F` |
| `#` hash | `%23` |

Everything else — `@ : [ ] % + = & \ | ^` and a space — parses correctly and needs no
encoding. **`/` is the one that bites, because AWS generates RDS master passwords from an
alphabet that includes it.**

Encode only the password, leaving the rest of the URL alone:

```bash
node -e 'console.log(encodeURIComponent(process.argv[1]))' 'YOUR_PASSWORD'
```

Then rebuild the URL as `postgres://USER:ENCODED@HOST:5432/DBNAME`.

The startup path checks this before constructing the pool, so a bad string produces one
line naming the offending character instead of an `ERR_INVALID_URL` from inside an ESM
import followed by a dozen unrelated "Invalid URL" failures from every query that follows.

## After a provider migration, check

1. `DATABASE_URL` points at RDS, and any stale URL from the previous provider is
   **deleted**, not just superseded.
2. The boot log shows the expected host and `tls=verified`.
3. RDS security group admits the application's egress addresses.
4. `rds.force_ssl=1` is set in the parameter group.
5. Sequences, extensions and default privileges came across — a `pg_dump`/`pg_restore`
   moves data but a partial restore can leave sequences behind, which surfaces later as
   duplicate-key errors on insert rather than at migration time.
