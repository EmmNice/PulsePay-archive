/**
 * The two tables behind the AI support centre: a trainable answer corpus, and a queue of
 * customers who asked for a person.
 *
 * ## WHY THIS EXISTS
 *
 * ### `support_kb_entries` — because the assistant could not be taught anything
 *
 * PulseAssist's entire knowledge was a template literal in `ai/prompts/general.ts`, compiled
 * into the server bundle. Correcting a wrong answer — a fee that changed, a step that moved,
 * a limit nobody updated — required a code change, a build and a deploy. So in practice the
 * assistant knew whatever it knew on the day it shipped, and the support team, who are the
 * only people who find out which answers are wrong, had no way to fix one.
 *
 * That is the difference between a support assistant and a brochure. This table is what makes
 * it trainable from the admin console: a curated question, the answer support wants given, and
 * the keywords that should reach it.
 *
 * Deliberately keyword-matched rather than embedded. There is no pgvector in this database and
 * no embedding pipeline, and adding one to serve a corpus of a few hundred support answers
 * would be a large amount of machinery for a small amount of recall. Keyword scoring is also
 * DEBUGGABLE, which matters more than it sounds: when an operator asks "why did it answer
 * that", a score over named keywords can be explained, and a cosine distance cannot.
 *
 * ### `support_handoffs` — because asking for a human did not reliably reach one
 *
 * Escalation depended entirely on the model choosing to emit `[HANDOVER]`. There was no
 * button, and no server-side detection of the request. A customer who typed "I want to speak
 * to a human" got a reply listing support channels — including "in-app live chat", which is
 * the conversation they were already in — and no person was ever told.
 *
 * A handoff is now an explicit record with a reference the customer can quote, carrying the
 * account number and email they supply so an agent can identify them before making contact.
 *
 * ## Ordering and failure
 *
 * Independent of every other migration; neither table has a foreign key. `ticket_id` is a
 * loose integer following the `support_tickets.transaction_id` precedent in this codebase —
 * the handoff record is evidence and must outlive anything it points at.
 *
 * Non-fatal at boot. No money path reads either table: a failure costs the support centre and
 * nothing else, and refusing to serve balances and transfers because a knowledge-base table
 * could not be created would be the wrong trade.
 *
 * Every statement is idempotent — safe on a fresh database, a partially-migrated one, or one
 * already migrated.
 */
import { pool } from "./db.js";

export const SUPPORT_AI_TABLES = [
  "support_kb_entries",
  "support_handoffs",
  "support_chat_turns",
  "support_chat_sessions",
  "support_chat_messages",
  "support_agent_presence",
] as const;

/**
 * Indexes whose uniqueness is load-bearing, and what breaks without each.
 */
export const SUPPORT_AI_UNIQUE_INDEXES = [
  {
    name: "support_handoffs_reference_idx",
    breaks:
      "the reference a customer quotes would stop being unique, so an agent searching for it " +
      "could open the wrong person's request",
  },
  {
    name: "support_chat_messages_seq_idx",
    breaks:
      "two messages in one conversation could share a position, so the order an agent reads " +
      "would not be the order things were said, and a reconnecting client resuming from a " +
      "sequence number could silently skip one",
  },
  {
    name: "support_chat_messages_token_idx",
    breaks:
      "a send retried after a dropped connection would post the message twice, which reads to " +
      "the agent as the customer repeating themselves",
  },
] as const;

/** Proves THIS migration created the tables, rather than something else. */
export const SUPPORT_AI_MIGRATION_MARKER =
  "Support AI centre: ensured by migrate_support_ai.ts at boot";

/**
 * The DDL, exported as data so a test can assert it.
 */
export function supportAiCommands(): string[] {
  return [
    /*
     * ── The trainable corpus ────────────────────────────────────────────────
     *
     * `question` is the canonical phrasing an operator writes; `keywords` is what actually
     * drives matching, kept separate on purpose. A question reads well in the admin list and
     * makes a poor matcher — "How do I fund my wallet?" shares almost no distinctive words
     * with "money no enter my account". The operator writes both: the question for humans,
     * the keywords for retrieval.
     *
     * `priority` breaks ties deterministically, so an operator can force a specific entry to
     * win without deleting the one it competes with.
     *
     * `times_served` is how support learns which answers are doing the work — and, more
     * usefully, which curated entries are never matched and are therefore written in language
     * no customer uses.
     */
    `CREATE TABLE IF NOT EXISTS support_kb_entries (
       id            SERIAL PRIMARY KEY,
       question      TEXT NOT NULL,
       answer        TEXT NOT NULL,
       keywords      TEXT NOT NULL DEFAULT '',
       category      VARCHAR,
       is_active     BOOLEAN NOT NULL DEFAULT TRUE,
       priority      INTEGER NOT NULL DEFAULT 0,
       times_served  INTEGER NOT NULL DEFAULT 0,
       created_by    VARCHAR,
       updated_by    VARCHAR,
       created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // The retrieval read: active entries, best priority first.
    `CREATE INDEX IF NOT EXISTS support_kb_entries_active_idx
       ON support_kb_entries (is_active, priority DESC)`,

    /*
     * ── The handoff queue ───────────────────────────────────────────────────
     *
     * `account_number` and `email` are what the customer types into the handoff form, NOT
     * copies of what we already hold. That is the point of asking: an agent needs the details
     * the customer believes are theirs, because a mismatch between what they type and what is
     * on the account is itself the most useful diagnostic in the queue.
     *
     * `transcript` is the conversation that led here. Without it an agent picks up a request
     * with no idea what was already tried, and the customer has to explain everything twice —
     * which is the complaint people actually have about being transferred.
     *
     * No foreign key on `user_id` or `ticket_id`: this record is evidence of a customer asking
     * for help and must survive anything it references.
     */
    `CREATE TABLE IF NOT EXISTS support_handoffs (
       id                   SERIAL PRIMARY KEY,
       reference            TEXT NOT NULL,
       user_id              VARCHAR,
       account_number       VARCHAR,
       email                VARCHAR,
       reason               TEXT,
       transcript           TEXT,
       status               VARCHAR NOT NULL DEFAULT 'WAITING',
       claimed_by_admin_id  VARCHAR,
       claimed_at           TIMESTAMPTZ,
       resolved_at          TIMESTAMPTZ,
       resolution_note      TEXT,
       ticket_id            INTEGER,
       created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // The reference is what a customer quotes, so it must identify exactly one request.
    `CREATE UNIQUE INDEX IF NOT EXISTS support_handoffs_reference_idx
       ON support_handoffs (reference)`,
    // The queue read: who is still waiting, oldest first.
    `CREATE INDEX IF NOT EXISTS support_handoffs_status_idx
       ON support_handoffs (status, created_at)`,
    // "Type an account number, see their requests" — the lookup the admin panel is built on.
    `CREATE INDEX IF NOT EXISTS support_handoffs_account_idx
       ON support_handoffs (account_number)`,
    `CREATE INDEX IF NOT EXISTS support_handoffs_user_idx
       ON support_handoffs (user_id, created_at DESC)`,

    /*
     * ── The assistant's memory ──────────────────────────────────────────────
     *
     * The support conversation used to live ONLY in the client's React state. The server received
     * whatever the app still happened to be holding and kept nothing, so leaving the chat screen and
     * coming back — or reloading the app — sent an empty history and the assistant genuinely started
     * again. A customer who had explained a failed transfer was asked to describe it from scratch,
     * and there was no way to tell that apart from a bug in the model.
     *
     * Turns are stored per user rather than per conversation, and read back through a time window.
     * A conversation object would need the customer to declare when a conversation has ended, which
     * a support chat has no natural moment for — Fin has "start a new chat", this does not.
     *
     * `role` is constrained to the two values the model accepts. A third would reach the provider
     * mapped to `user`, i.e. it would put words in the customer's mouth, so the database refuses it
     * rather than the mapping layer silently absorbing it.
     *
     * No foreign key on `user_id`: this is evidence of what the assistant was told and what it
     * answered, and it must survive anything it references.
     */
    `CREATE TABLE IF NOT EXISTS support_chat_turns (
       id          SERIAL PRIMARY KEY,
       user_id     VARCHAR NOT NULL,
       role        VARCHAR NOT NULL CHECK (role IN ('user', 'assistant')),
       text        TEXT NOT NULL,
       created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // The only read: this customer's most recent turns.
    `CREATE INDEX IF NOT EXISTS support_chat_turns_user_idx
       ON support_chat_turns (user_id, created_at DESC)`,

    /*
     * ══ LIVE CHAT: SESSIONS ═════════════════════════════════════════════════
     *
     * A conversation a customer can leave and come back to, and that a human can TAKE OVER in place.
     *
     * ## Why this supersedes support_chat_turns
     *
     * That table stored the assistant's memory as a rolling window of turns per user, because a
     * support chat had no notion of a conversation that begins and ends. It does now — a session is
     * exactly that notion — so the model's history and the transcript the customer sees are the same
     * rows, in `support_chat_messages`. Two stores for one conversation is how they drift.
     * `support_chat_turns` is left in place rather than dropped: nothing reads it, and dropping a
     * table in production to tidy up is a worse trade than an unused one sitting there.
     *
     * ## The status ladder, and why CLOSED is terminal
     *
     *   AI             the assistant is answering
     *   WAITING_AGENT  the customer asked for a person; this is the agent queue
     *   WITH_AGENT     an agent has claimed it and is talking to them
     *   CLOSED         finished, read-only, forever
     *
     * A closed session cannot be reopened, by requirement: when support closes the issue the customer
     * starts a NEW chat rather than reviving an old one. That is enforced in the store and again by
     * the CHECK below refusing any status outside the ladder — so a "reopen" would have to be written
     * deliberately rather than fall out of an UPDATE somebody wrote in a hurry.
     *
     * ## No case, deliberately
     *
     * Asking for a human does NOT raise a `PP-` case. A case is the formal record for something that
     * needs tracking and a resolution; this is a conversation. They were conflated, which is how a
     * customer ended up being told to reply to an EMAIL to continue a live chat. Cases are still
     * created by the raise-a-case flow, and only by it.
     *
     * `next_seq` is the per-session sequence allocator. It lives on this row so that allocating a
     * number takes a single row lock — see `store.ts`. Without it, two writers computing
     * MAX(seq)+1 concurrently produce the same number, and the unique index below turns that into a
     * failed send rather than two messages silently sharing a position.
     */
    `CREATE TABLE IF NOT EXISTS support_chat_sessions (
       id              SERIAL PRIMARY KEY,
       user_id         VARCHAR NOT NULL,
       status          VARCHAR NOT NULL DEFAULT 'AI'
                       CHECK (status IN ('AI', 'WAITING_AGENT', 'WITH_AGENT', 'CLOSED')),
       title           TEXT,
       preview         TEXT,
       next_seq        INTEGER NOT NULL DEFAULT 0,
       agent_staff_id  VARCHAR,
       agent_name      TEXT,
       waiting_since   TIMESTAMPTZ,
       claimed_at      TIMESTAMPTZ,
       closed_at       TIMESTAMPTZ,
       closed_by       VARCHAR,
       created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
       updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // The customer's saved chat list, most recently active first.
    `CREATE INDEX IF NOT EXISTS support_chat_sessions_user_idx
       ON support_chat_sessions (user_id, updated_at DESC)`,
    /*
     * The agent queue: who is waiting, longest first. Partial, because the queue only ever asks
     * about sessions that are not finished, and an index carrying every closed conversation for the
     * life of the product would be read for nothing on every poll.
     */
    `CREATE INDEX IF NOT EXISTS support_chat_sessions_queue_idx
       ON support_chat_sessions (status, waiting_since)
       WHERE status IN ('WAITING_AGENT', 'WITH_AGENT')`,

    /*
     * ══ LIVE CHAT: WHO IS ACTUALLY AT THEIR DESK ════════════════════════════
     *
     * Auto-assignment needs to know which agents are present, and "has a login" is not the same
     * question. Handing a waiting customer to somebody who logged in this morning and went out is
     * worse than leaving them in the queue: the queue is visible and a parked chat is not.
     *
     * So presence is a heartbeat, and the heartbeat is traffic that already exists — the agent
     * console polls the queue every five to twelve seconds while it is open, and each poll stamps
     * this table. No new client work, and nothing to remember to send.
     *
     * One row per staff member, overwritten. There is no history here on purpose: this answers "is
     * this person here right now", and a log of every poll would be an enormous table nobody reads.
     */
    `CREATE TABLE IF NOT EXISTS support_agent_presence (
       staff_id      text PRIMARY KEY,
       staff_name    text NOT NULL,
       last_seen_at  timestamptz NOT NULL DEFAULT now()
     )`,

    /*
     * ══ LIVE CHAT: MESSAGES ═════════════════════════════════════════════════
     *
     * One row per thing said, by anybody. `author` spans the assistant, the customer, a human agent
     * and the system, so a takeover is a change of author within one thread rather than a jump to a
     * different surface — which is the whole point of the redesign.
     *
     * ## seq: ordering AND resume, and why it is not created_at
     *
     * `created_at` cannot order a chat. Two messages can share a millisecond, clocks are not
     * monotonic, and a client reconnecting needs to say "I have everything up to X" in a way that
     * cannot skip or repeat — a timestamp cursor does both at a boundary. `seq` is a gapless integer
     * per session: the client resumes with `sinceSeq` and the server replays `seq > sinceSeq` from
     * this table, so recovery does not depend on any in-memory buffer surviving.
     *
     * UNIQUE (session_id, seq) is the guarantee. If the allocator is ever raced, the second writer
     * fails loudly instead of two messages occupying the same position in one conversation.
     *
     * ## client_token: dedup
     *
     * A send that times out on a bad connection gets retried by the client. Without a token that
     * posts the message twice, and on a support thread a duplicate is not cosmetic — it looks to the
     * agent like the customer said the same thing twice, and to the customer like a bug. The partial
     * unique index makes the retry idempotent: same token, same session, same row.
     */
    `CREATE TABLE IF NOT EXISTS support_chat_messages (
       id              SERIAL PRIMARY KEY,
       session_id      INTEGER NOT NULL REFERENCES support_chat_sessions(id) ON DELETE CASCADE,
       seq             INTEGER NOT NULL,
       author          VARCHAR NOT NULL
                       CHECK (author IN ('customer', 'assistant', 'agent', 'system')),
       author_staff_id VARCHAR,
       author_name     TEXT,
       text            TEXT NOT NULL,
       client_token    VARCHAR,
       created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
     )`,
    // Ordering, and the guarantee that no two messages share a position.
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_messages_seq_idx
       ON support_chat_messages (session_id, seq)`,
    // Dedup. Partial, because most messages (the assistant's, the system's) carry no token.
    `CREATE UNIQUE INDEX IF NOT EXISTS support_chat_messages_token_idx
       ON support_chat_messages (session_id, client_token)
       WHERE client_token IS NOT NULL`,
  ];
}

export interface SupportAiMigrationResult {
  created: string[];
  present: string[];
  uniqueIndexesVerified: string[];
}

export async function runSupportAiMigration(): Promise<SupportAiMigrationResult> {
  const client = await pool.connect();
  try {
    // Measured before the DDL so the boot log reports what THIS run changed, rather than
    // claiming "created" on every restart for the life of the service.
    const before = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
      [[...SUPPORT_AI_TABLES]],
    );
    const already = new Set(before.rows.map((r) => r.table_name));

    for (const statement of supportAiCommands()) {
      await client.query(statement);
    }

    const after = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables WHERE table_name = ANY($1)`,
      [[...SUPPORT_AI_TABLES]],
    );
    const present = after.rows.map((r) => r.table_name).sort();
    const created = present.filter((t) => !already.has(t));

    /*
     * Verify rather than trust. A non-unique reference index does not fail loudly — it fails
     * the day two handoffs share a reference and an agent opens the wrong customer's request.
     * Reported, not thrown: the insert would fail visibly on its own, and aborting here would
     * skip the annotation below without fixing anything.
     */
    const uniqueIndexesVerified: string[] = [];
    for (const idx of SUPPORT_AI_UNIQUE_INDEXES) {
      const found = await client.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname = $1`,
        [idx.name],
      );
      const def = found.rows[0]?.indexdef ?? "";
      if (/UNIQUE/i.test(def)) uniqueIndexesVerified.push(idx.name);
      else {
        console.warn(
          `[Support AI migration] ${idx.name} is missing or not UNIQUE — ${idx.breaks}. ` +
            `indexdef: ${def || "(none)"}`,
        );
      }
    }

    // Provenance, best-effort. Interpolated because `COMMENT ON ... IS $1` is a Postgres
    // syntax error; the value is a module constant and never input.
    for (const table of present) {
      try {
        await client.query(
          `COMMENT ON TABLE ${table} IS '${SUPPORT_AI_MIGRATION_MARKER.replace(/'/g, "''")}'`,
        );
      } catch (err) {
        console.warn(
          `[Support AI migration] could not annotate ${table} (cosmetic, ignored):`,
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (created.length > 0) console.log(`[Support AI migration] created ${created.join(", ")}`);
    console.log(
      `[Support AI migration] ${present.length}/${SUPPORT_AI_TABLES.length} tables in place ` +
        `(${present.join(", ")}); ${uniqueIndexesVerified.length}/` +
        `${SUPPORT_AI_UNIQUE_INDEXES.length} unique indexes verified.`,
    );

    return { created, present, uniqueIndexesVerified };
  } finally {
    client.release();
  }
}
