# Database configuration

PostgreSQL on **AWS RDS**, accessed with `pg` (node-postgres) through Drizzle.

There is no Supabase in this project and never has been. If you are looking for a
"Supabase URL" to change, the variable you actually want is `DATABASE_URL`.

## Environment variables

| Variable | Required | Purpose |
|---|---|---|
| `DATABASE_URL` | yes | The connection string. |
| `PRIMARY_DATABASE_URL` | no | Legacy alias, takes precedence when set. |
| `DATABASE_CA_CERT` | strongly recommended | RDS CA bundle as PEM, enabling certificate verification. |
| `DATABASE_CA_CERT_PATH` | alternative | Path to the same bundle on disk. |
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
`sslmode=require` in the URL. Three outcomes, logged on every boot as
`tls=verified|unverified|disabled`:

- **`verified`** — a CA was supplied. Encrypted, and the server's identity is checked.
  This is the target state.
- **`unverified`** — no CA. Encrypted against passive capture but not against
  interception. Permitted, because requiring verification without a CA would refuse the
  connection outright and take a running deployment down. Warns loudly on every boot.
- **`disabled`** — `sslmode=disable` in the URL. Allowed in development, refuses to
  start in production.

### Getting to `verified`

Download the RDS CA bundle for your region and set it as `DATABASE_CA_CERT`:

```bash
curl -o rds-ca.pem https://truststore.pki.rds.amazonaws.com/<region>/<region>-bundle.pem
```

Node does **not** trust the Amazon RDS CA out of the box, which is why the certificate
cannot simply be verified by default. Confirmed by execution against a TLS-enabled
PostgreSQL: with no CA supplied, `ssl: true` is rejected with "self-signed certificate";
with the correct CA the connection succeeds over TLSv1.3; and with an unrelated CA it is
correctly refused, so the verification is real rather than decorative.

Belt and braces: set `rds.force_ssl=1` in the RDS parameter group as well, so the
**server** rejects any plaintext connection regardless of what a client asks for.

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
# Railway one-off command, or fly ssh console, or ECS exec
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
