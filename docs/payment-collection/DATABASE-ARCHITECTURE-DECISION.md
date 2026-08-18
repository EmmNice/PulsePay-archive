# Decision — PostgreSQL architecture for Payment Collection

**Status: OPTION A APPROVED by the owner, 2026-08-18.** Payment Collection gets its **own PostgreSQL
database in its own Railway project**. The main PulsePay consumer PostgreSQL stays completely
separate. Public TCP access is **not** enabled, and the consumer database and its networking are
**not** modified.

Option B (cross-project access to the consumer database) is **rejected and closed**. It is retained
below as the record of why, not as a fallback to reach for.

**Infrastructure state: still nothing created.** Approving the architecture is not approval to
deploy. No Railway project, database, connection string or proxy exists yet — the owner approves the
final Railway configuration and domains before anything is created. See `RAILWAY-SETUP.md`.

This document exists because a fact about Railway invalidated an assumption in the previously
approved design, and the correction was a decision rather than a detail.

---

## 1. What changed, and why this needs deciding

The approved data design was: **shared PostgreSQL infrastructure, with Collect in its own schema, its
own least-privilege role, and its own row-level security.** That design is sound and nothing below
questions it.

What it assumed is that Collect could *reach* a database living in the consumer's Railway project.
It cannot, by default:

> Railway's private network is scoped to a single environment within a project. Services in other
> projects cannot reach yours over it at all.
> — [Railway: Lock Down a Production Project](https://docs.railway.com/guides/lock-down-production-project),
> [Best Practices](https://docs.railway.com/overview/best-practices),
> [private-networking troubleshooting](https://docs.railway.com/databases/troubleshooting/enotfound-redis-railway-internal)

So "separate Railway project" and "shared database over private networking" are mutually exclusive on
Railway. Sharing the database across projects requires the **public TCP proxy**, and Railway is
explicit that this is billed:

> Keep in mind that you will be billed for Network Egress when using the TCP Proxy.
> — [Railway: PostgreSQL](https://docs.railway.com/databases/postgresql)

Railway's own community guidance describes exactly this situation — a service in one project talking
to Postgres in another must use the public URL, which is where the egress comes from
([Central Station](https://station.railway.com/questions/architecture-optimization-consolidate-c-0fba8a47)).

*Content above is summarised from Railway's documentation; wording is mine.*

---

## 2. The two options

### Option A — Collect gets its own PostgreSQL, inside the Collect project

One Postgres service in the new Collect project. Collect reaches it over **private networking**
(`postgres.railway.internal`), never over the public internet. The `collect` schema, the
`collect_app` least-privilege role and RLS all stay exactly as designed — those exist to isolate
*merchants from each other* inside Collect, and they work identically on a dedicated instance.

### Option B — Controlled cross-project access to the consumer's PostgreSQL

The database stays where it is. Its **TCP proxy is enabled** so the Collect API can connect from the
other project over the public internet with `sslmode=require`, using the `collect_app` role, with
consumer tables protected by `REVOKE`/schema privileges.

---

## 3. Implications, side by side

### 3.1 Security

| | Option A — own database | Option B — cross-project |
|---|---|---|
| Network exposure | **None.** Private networking only; the TCP proxy stays disabled | **The database holding consumer banking data becomes reachable from the public internet.** Railway Postgres has no built-in IP allow-list, so exposure is to anyone holding a credential |
| Transport | Private network | Public internet, TLS (`sslmode=require`) mandatory |
| Blast radius of a leaked Collect credential | Collect data only | Reaches a database that also holds consumer data. Containment depends entirely on GRANT/REVOKE being right, forever |
| Privileged accounts | Collect's owner role governs Collect only | One owner/superuser account can read both products. Two pipelines need that credential |
| Regulatory story | "Each product has its own database" — trivial to explain | "One database, two products, separated by in-database privileges, reachable publicly" — defensible but requires proving privilege configuration |

**The decisive point:** enabling the TCP proxy on the consumer's PostgreSQL *is a change to consumer
infrastructure*, which is explicitly out of bounds. Option B cannot be implemented without it.

### 3.2 Cost

| | Option A | Option B |
|---|---|---|
| Instance cost | One additional Postgres (compute + storage baseline) | None |
| Data transfer | **Zero.** Private, intra-project traffic is not billed as egress | **Billed egress on every query, forever**, and it scales with traffic |
| Latency | Private network hop | Public proxy round-trip on every statement. The ledger posting is several statements inside one transaction, so the penalty multiplies per payment |
| Shape of the cost | Predictable and fixed | Variable, grows with volume, and hardest to control exactly when the product succeeds |

At today's volume Option B is cheaper. At any real volume the per-query egress plus the latency tax
on a multi-statement financial transaction reverses that.

### 3.3 Backup and restore

| | Option A | Option B |
|---|---|---|
| Backup scope | Collect only | One backup spanning both products |
| **Independent restore** | **Yes** — Collect can be restored to a point in time without touching consumer data | **No.** A point-in-time restore of Collect would roll back consumer banking to the same instant |
| Retention policy | Set per product | One policy must satisfy whichever product is stricter |

This is the strongest operational argument. For a money-moving system, "we cannot restore this
product without also rewinding the bank" is close to unacceptable.

### 3.4 Migrations

| | Option A | Option B |
|---|---|---|
| Isolation | Collect DDL physically cannot touch consumer tables | Safe by schema + privileges, and already guarded by tests — but not physically impossible |
| Contention | A long index build affects Collect only | A heavy Collect migration consumes shared I/O, locks and connections, and can degrade consumer banking |
| Credential | Collect's own owner role | Requires the OWNER credential on the shared database, now used by two products' pipelines |
| Runner | Unchanged (`db:migrate`, owner role, service runs as `collect_app`) | Unchanged |

### 3.5 Operations

| | Option A | Option B |
|---|---|---|
| **Failure domain** | **Isolated.** A Collect database incident cannot take down consumer banking | **Shared.** A runaway Collect query, lock pile-up or disk-fill can take down consumer banking, and vice versa |
| Connection limits | Collect has its own ceiling | Collect's pool competes with the consumer's for one `max_connections`; exhaustion in either starves the other |
| Maintenance windows | Independent | Coupled |
| Monitoring | Two databases to watch | One |
| Alignment with the platform | Matches Railway's own best-practice advice to keep services with their database in one project | Works against it |

---

## 4. Recommendation — **Option A**, for this stage *(approved)*

1. **Option B cannot be done within the constraints.** It requires enabling a public proxy on the
   consumer's database, which is a modification to consumer infrastructure.
2. **It is the cheapest possible moment to choose.** Collect holds no production data, so starting on
   its own database costs one service and no migration. Separating later means moving live financial
   records.
3. **It preserves the isolation the whole separation exists for.** Two products sharing one database
   are re-coupled at the least visible and most dangerous layer — a shared failure domain, a shared
   connection ceiling and an all-or-nothing restore. Enforcing separation in code and then sharing a
   database would undo most of the benefit.
4. **The shared database buys nothing functionally.** Collect never reads consumer tables — that is
   enforced by `product-separation.test.ts`. So sharing offers only a possible cost saving, against
   the risks above. Where two products genuinely need each other's data, the correct integration is
   an API call, not a shared database.
5. **The approved data design is retained in full.** Own `collect` schema, own `collect_app`
   least-privilege role, own RLS, and the `DB-ROLES` provisioning runbook — all unchanged. Option A
   changes only *which instance* those live on.

**Honest note on the deviation:** this departs from the earlier "shared PostgreSQL infrastructure
where appropriate". My assessment was that Railway's project-scoped networking makes *appropriate*
not apply here — sharing would cost more than it saves and would require touching consumer
infrastructure. **The owner accepted this and approved Option A on 2026-08-18**, with the added
constraints that public TCP access stays off and the consumer database and its networking are not
modified.

---

## 5. The approved architecture, and its constraints

As approved:

| | |
|---|---|
| Database | A PostgreSQL service **inside the Collect Railway project** |
| Consumer PostgreSQL | **Untouched.** Not shared, not proxied, not reconfigured. No consumer networking change of any kind |
| Reachability | **Private networking only** (`*.railway.internal`) |
| Public TCP proxy | **Not enabled** — neither on Collect's database nor on the consumer's |
| Data design | Unchanged from the approved design: own `collect` schema, own tables, `collect_app` least-privilege runtime role, forced RLS |
| Runtime credential | `COLLECT_DATABASE_URL` = `collect_app`. **Never the owner** — RLS does not apply to a superuser, so using the owner silently disables tenant isolation |
| Migration credential | `COLLECT_MIGRATION_DATABASE_URL` = schema owner, used only by the migration step |

### 5.1 One consequence worth stating plainly: migrations must run inside Railway

"Private networking only, no public TCP proxy" is the right security posture and it has a direct
operational cost that must not be discovered on deploy day:

**`*.railway.internal` does not resolve from an operator's laptop.** So migrations cannot be run from
a checkout against the production database. There is no partial version of this — without the proxy
the database is simply not reachable from outside the project's network.

The migration step therefore has to execute *inside* the Railway environment. That is why the
production image now ships the compiled migration CLI and the SQL files, and why the runbook uses a
Railway **pre-deploy command**:

```
node artifacts/collect-api/dist/db/cli/migrate.js
```

The alternative — enabling the TCP proxy whenever a migration is needed — would mean the database is
publicly reachable exactly when it is being structurally changed, which is the worst possible moment.
Rejected.

### 5.2 Steps, once the Railway configuration and domains are approved

1. Create the Collect Railway project and add a PostgreSQL service to it (no consumer change).
2. Run the `DB-ROLES` runbook (`EXTERNAL-DEPENDENCIES.md`): create `collect_app` with least
   privilege, confirm RLS is forced, and **verify the app role cannot bypass it**. That verification
   is the difference between believing tenant isolation works and knowing it.
3. Set `COLLECT_DATABASE_URL` (private, `collect_app`) and `COLLECT_MIGRATION_DATABASE_URL` (owner).
4. Apply migrations via the pre-deploy command in §5.1.
5. Leave the TCP proxy disabled. If an operator ever genuinely needs `psql`, that is a deliberate,
   time-boxed, logged exception — not a standing configuration.
6. Confirm `GET /v1/ready` reports the database healthy.

## 6. Option B — rejected, and why it stays rejected

Recorded so the question is not silently reopened later. Had Option B been chosen it would have
required, before being safe:

- Explicit approval to enable the TCP proxy on the consumer's PostgreSQL — a consumer-infrastructure
  change, which the owner has ruled out.
- `sslmode=require` enforced, and verification that the driver actually validates rather than merely
  requesting TLS.
- A privilege audit proving `collect_app` cannot read a single consumer table, re-run as a test.
- An accepted answer to: *how do we restore Collect to a point in time without rewinding consumer
  banking?* There is no good answer, which is the strongest single reason this option is wrong for a
  financial system.
- A connection-limit budget split between the two products, with alerting before exhaustion.

If cost ever makes cross-project access tempting again, the question to ask first is not "can we
share the database" but "can Collect get what it needs from an API call" — which today it does not
need at all, since it reads no consumer data.
