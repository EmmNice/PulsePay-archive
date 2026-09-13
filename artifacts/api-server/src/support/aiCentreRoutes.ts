/**
 * The AI support centre: a trainable answer corpus, and a queue of customers who asked for a
 * person.
 *
 * ## Why this is a separate module from `support/routes.ts`
 *
 * Because they are separate products, and conflating them is the confusion this exists to
 * remove. A CASE is a formal record with a reference, a status and an audit trail; it is
 * followed, not conversed with. The ASSISTANT is a conversation that can hand you to a human.
 * They were beginning to blur — the case screen had a chat composer, the assistant told people
 * to go and find "live chat" — and keeping the code apart is what keeps the products apart.
 *
 * ## What is here
 *
 *   - `POST /api/support/handoff` — the customer asks for a person, and supplies the account
 *     number and email an agent should identify them by.
 *   - the admin handoff queue: list, claim, resolve.
 *   - `GET /api/admin/support/lookup` — type an account number, see who it is.
 *   - the admin training surface for `support_kb_entries`, including a preview that explains
 *     what a given question would match and why.
 *
 * ## PII discipline
 *
 * The lookup returns MASKED details, exactly as `/api/admin/users` does, and reuses
 * `maskAdminUser` rather than formatting its own. Unmasking already exists as a deliberate,
 * password-confirmed, audited step (`POST /api/admin/users/:userId/reveal-contact`), and this
 * surface deliberately does not become a second way around it — a new endpoint that quietly
 * returned full phone numbers would make that control decorative.
 */
import type { Express } from "express";
import { eq } from "drizzle-orm";
import { users } from "@workspace/db";
import { db, pool } from "../db.js";
import { effectiveLimitsPayload } from "../limits.js";
import { maskAdminUser } from "../piiMask.js";
import { scoreEntry, type KbEntry } from "./knowledgeBase.js";
import { TicketService } from "./TicketService.js";

interface Deps {
  isAuthenticated: any;
  isAdminMiddleware: any;
  getUserId: (req: any) => string;
}

/**
 * A reference the customer can quote.
 *
 * `HO-` so it is instantly distinguishable from a case's `PP-`; an operator reading a
 * reference should know which of the two systems it belongs to without looking it up. Same
 * ambiguity-free alphabet as ticket references — no `0`/`O`, no `1`/`I`/`L` — because this
 * gets read aloud down a phone line.
 */
const REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function generateHandoffReference(): string {
  let out = "";
  for (let i = 0; i < 6; i++) out += REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)];
  return `HO-${out}`;
}

const HANDOFF_STATUSES = ["WAITING", "CLAIMED", "RESOLVED", "CANCELLED"] as const;
type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

/** Nigerian NUBAN is 10 digits. Anything else is a typo, not a lookup. */
function normaliseAccountNumber(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return digits.length === 10 ? digits : null;
}

function cap(value: unknown, max: number): string {
  return String(value ?? "").trim().slice(0, max);
}

export function registerSupportAiRoutes(app: Express, deps: Deps): void {
  const { isAuthenticated, isAdminMiddleware, getUserId } = deps;

  // ══════════════════════════════════════════════════════════════════════════
  // Customer: ask for a human
  // ══════════════════════════════════════════════════════════════════════════

  /**
   * The customer asks to be transferred to a person.
   *
   * ## Why a form, and why these two fields
   *
   * Escalation used to depend entirely on the model choosing to emit `[HANDOVER]`. There was no
   * button and no server-side detection, so "I want to speak to a human" was answered with a
   * list of support channels — one of which was the chat they were already in — and no person
   * was ever told. This endpoint makes the request explicit and unmissable.
   *
   * The account number and email are asked for rather than read off the session on purpose.
   * What an agent needs is what the CUSTOMER believes their details are: a mismatch between
   * what they type and what is on the account is itself the most useful thing in the queue,
   * and it is invisible if we quietly substitute our own record.
   *
   * The session's user id is recorded alongside, so the two can be compared rather than
   * confused.
   */
  app.post("/api/support/handoff", isAuthenticated, async (req: any, res) => {
    try {
      const userId = getUserId(req);
      const accountNumber = normaliseAccountNumber(req.body?.accountNumber);
      const email = cap(req.body?.email, 200);
      const reason = cap(req.body?.reason, 2000);
      const transcript = cap(req.body?.transcript, 20000);

      if (!accountNumber) {
        res.status(400).json({
          code: "ACCOUNT_NUMBER_INVALID",
          message: "Enter your 10-digit PulsePay account number.",
        });
        return;
      }
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
        res.status(400).json({
          code: "EMAIL_INVALID",
          message: "Enter the email address on your PulsePay account.",
        });
        return;
      }

      /*
       * One open request per customer.
       *
       * Somebody who taps "Talk to a human" twice while waiting has not made two requests, and
       * a queue with duplicates wastes the time of the agent who picks up the second one. The
       * existing reference is returned so the customer sees continuity rather than a new
       * number, which would suggest the first one was lost.
       */
      const existing = await pool.query<{ reference: string }>(
        `SELECT reference FROM support_handoffs
          WHERE user_id = $1 AND status IN ('WAITING','CLAIMED')
          ORDER BY created_at DESC LIMIT 1`,
        [userId],
      );
      if (existing.rows[0]) {
        /*
         * Deliberately does NOT create a ticket.
         *
         * This branch skips the INSERT, so there is already a handoff row and — since the
         * row that created it also created a ticket — already a ticket. Creating another
         * here would put two cases in the agent queue for one customer who simply tapped
         * twice, which is the exact duplication this dedupe exists to prevent.
         */
        res.status(200).json({
          reference: existing.rows[0].reference,
          alreadyWaiting: true,
          message: "You're already in the queue. Our team will reach out shortly.",
        });
        return;
      }

      const reference = generateHandoffReference();
      await pool.query(
        `INSERT INTO support_handoffs
           (reference, user_id, account_number, email, reason, transcript, status)
         VALUES ($1, $2, $3, $4, $5, $6, 'WAITING')`,
        [reference, userId, accountNumber, email, reason || null, transcript || null],
      );

      /*
       * ── Raise a case for the agent, and link it ────────────────────────────────
       *
       * `support_handoffs.ticket_id` has existed since the table was created and nothing
       * ever wrote to it. So a customer who asked for a human produced a queue entry that
       * lived entirely outside the case system: no status transitions, no SLA clock, no
       * audit trail, and nothing in the admin Cases list.
       *
       * The handoff row stays the customer-facing artefact and keeps its own `HO-`
       * reference — `lib/humanHandoffIntent.ts` argues, correctly, that one action should
       * produce one reference, so the `PP-` case number is internal and is NOT returned
       * here. The link is one-directional by design: the migration's own comment says
       * there is no foreign key because the handoff is evidence of a customer asking for
       * help and must outlive anything it points at.
       *
       * AFTER the insert and inside its own try: the handoff is the record that matters,
       * and a failure to raise the case must not lose it or fail the customer's request.
       * A handoff with a null `ticket_id` is visibly unlinked in the admin queue, which is
       * recoverable; a lost handoff is not.
       */
      let ticketId: number | null = null;
      try {
        const [user] = await db
          .select({ id: users.id, firstName: users.firstName, lastName: users.lastName, email: users.email })
          .from(users)
          .where(eq(users.id, userId));

        const description = [
          `Customer asked to speak to a person (handoff ${reference}).`,
          `Account number given: ${accountNumber}`,
          `Email given: ${email}`,
          reason ? `\nWhat they need help with:\n${reason}` : null,
          transcript ? `\nConversation so far:\n${transcript}` : null,
        ]
          .filter(Boolean)
          .join("\n");

        const ticket = await TicketService.create(
          {
            userId,
            source: "app",
            category: "general",
            issueType: "question",
            subject: `Customer requested a human (${reference})`,
            description,
            /*
             * The account number and email the CUSTOMER TYPED, not the ones on the
             * session. That is deliberate and is documented on the form: a mismatch
             * between what they typed and what the account actually holds is itself the
             * diagnostic an agent needs.
             */
            contact: { name: [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || undefined, email },
          },
          {
            type: "customer",
            id: userId,
            name: [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || user?.email || "Customer",
          },
        );

        if (ticket) {
          // Straight to ESCALATED: the customer has already said the assistant cannot
          // help them, so this must not sit in the triage queue waiting to be read.
          await TicketService.escalate(
            ticket.id,
            { type: "system", name: "PulsePay" },
            `Customer requested a human via the support assistant (handoff ${reference})`,
          );
          ticketId = ticket.id;
          await pool.query(`UPDATE support_handoffs SET ticket_id = $1, updated_at = now() WHERE reference = $2`, [
            ticketId,
            reference,
          ]);
        }
      } catch (ticketErr) {
        console.error(`[SupportAI] handoff ${reference} recorded but the case could not be raised:`, ticketErr);
      }

      res.status(201).json({
        reference,
        alreadyWaiting: false,
        message: "A member of our team will reach out to you shortly.",
      });
    } catch (err) {
      console.error("[SupportAI] handoff failed:", err);
      res.status(500).json({ message: "We could not record that request. Please try again." });
    }
  });

  /** The customer's own handoff requests, so the app can show "you're in the queue". */
  app.get("/api/support/handoff/mine", isAuthenticated, async (req: any, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT reference, status, reason, created_at, claimed_at, resolved_at, resolution_note
           FROM support_handoffs WHERE user_id = $1 ORDER BY created_at DESC LIMIT 10`,
        [getUserId(req)],
      );
      res.json({ handoffs: rows });
    } catch (err) {
      console.error("[SupportAI] handoff list failed:", err);
      res.json({ handoffs: [] });
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // Admin: the handoff queue
  // ══════════════════════════════════════════════════════════════════════════

  app.get(
    "/api/admin/support/handoffs",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const status = String(req.query.status ?? "").trim().toUpperCase();
        const filtered = (HANDOFF_STATUSES as readonly string[]).includes(status);
        /*
         * The linked case's REFERENCE, not just its numeric id.
         *
         * An agent replying to a handoff writes to the linked case's thread, and the reply endpoint
         * (`POST /api/admin/support/tickets/:reference/messages`) is keyed on the reference. Sending
         * only `ticket_id` meant the console could display "Linked case: #79" and still had no way
         * to address it — so the queue had a transcript, a claim button, and no way to say anything
         * to the customer.
         */
        const { rows } = await pool.query(
          filtered
            ? `SELECT h.*, t.reference AS ticket_reference
                 FROM support_handoffs h
                 LEFT JOIN support_tickets t ON t.id = h.ticket_id
                WHERE h.status = $1 ORDER BY h.created_at ASC LIMIT 200`
            : `SELECT h.*, t.reference AS ticket_reference
                 FROM support_handoffs h
                 LEFT JOIN support_tickets t ON t.id = h.ticket_id
                ORDER BY
                 CASE h.status WHEN 'WAITING' THEN 0 WHEN 'CLAIMED' THEN 1 ELSE 2 END,
                 h.created_at ASC LIMIT 200`,
          filtered ? [status] : [],
        );
        const counts = await pool.query<{ status: string; n: string }>(
          `SELECT status, count(*)::text AS n FROM support_handoffs GROUP BY status`,
        );
        res.json({
          handoffs: rows,
          counts: Object.fromEntries(counts.rows.map((r) => [r.status, Number(r.n)])),
        });
      } catch (err) {
        console.error("[SupportAI] admin handoff list failed:", err);
        res.status(500).json({ message: "Could not load the handoff queue." });
      }
    },
  );

  /**
   * Claim a request, so two agents do not both contact the same customer.
   *
   * Conditional on the row still being `WAITING`, in the UPDATE itself rather than in a
   * read-then-write. Two agents pressing claim in the same second is exactly the case this
   * guards, and a check performed in application code loses that race.
   */
  app.post(
    "/api/admin/support/handoffs/:reference/claim",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const adminId = getUserId(req);
        const { rows } = await pool.query(
          `UPDATE support_handoffs
              SET status = 'CLAIMED', claimed_by_admin_id = $2, claimed_at = now(), updated_at = now()
            WHERE reference = $1 AND status = 'WAITING'
            RETURNING *`,
          [String(req.params.reference).toUpperCase(), adminId],
        );
        if (!rows[0]) {
          res.status(409).json({
            code: "ALREADY_CLAIMED",
            message: "Someone else has already picked this up.",
          });
          return;
        }
        res.json({ handoff: rows[0] });
      } catch (err) {
        console.error("[SupportAI] claim failed:", err);
        res.status(500).json({ message: "Could not claim that request." });
      }
    },
  );

  app.post(
    "/api/admin/support/handoffs/:reference/resolve",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const note = cap(req.body?.note, 2000);
        const { rows } = await pool.query(
          `UPDATE support_handoffs
              SET status = 'RESOLVED', resolved_at = now(), resolution_note = $2, updated_at = now()
            WHERE reference = $1 AND status IN ('WAITING','CLAIMED')
            RETURNING *`,
          [String(req.params.reference).toUpperCase(), note || null],
        );
        if (!rows[0]) {
          res.status(409).json({ message: "That request is no longer open." });
          return;
        }
        res.json({ handoff: rows[0] });
      } catch (err) {
        console.error("[SupportAI] resolve failed:", err);
        res.status(500).json({ message: "Could not resolve that request." });
      }
    },
  );

  /**
   * Type an account number, see who it is.
   *
   * ## Why this did not exist
   *
   * The admin console's customer search filtered the whole user list CLIENT-side over name and
   * email only — the payload did not even carry an account number. So an agent holding the one
   * identifier a customer always knows had no way to use it.
   *
   * ## Masked, and deliberately not a way around the reveal flow
   *
   * Returns `maskAdminUser`'s output, the same shape `/api/admin/users` returns. Full contact
   * details already have a deliberate path — `POST /api/admin/users/:userId/reveal-contact`,
   * which re-checks the admin's own password and writes an `admin_pii_unmask` security event.
   * Returning unmasked details here would make that control decorative, so this returns the
   * `userId` the existing flow needs and stops there.
   */
  app.get(
    "/api/admin/support/lookup",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const accountNumber = normaliseAccountNumber(req.query.accountNumber);
        if (!accountNumber) {
          res.status(400).json({
            code: "ACCOUNT_NUMBER_INVALID",
            message: "Enter a 10-digit account number.",
          });
          return;
        }

        const { rows } = await pool.query<{ user_id: string }>(
          `SELECT user_id FROM virtual_accounts
            WHERE account_number = $1 AND is_active = TRUE LIMIT 1`,
          [accountNumber],
        );
        if (!rows[0]) {
          res.status(404).json({ code: "NOT_FOUND", message: "No account with that number." });
          return;
        }
        const userId = rows[0].user_id;

        /*
         * Drizzle for the user row, raw SQL for the rest.
         *
         * Not a style preference — a bug fix. This was `pool.query("SELECT * FROM users")`, and raw
         * `pg` returns the COLUMN names: `kyc_tier`, `first_name`. The console reads the camelCase
         * shape every other admin endpoint returns (`/api/admin/users` goes through drizzle), so
         * `kycTier` was undefined and the panel rendered `Tier ${undefined ?? 0}` — a confident
         * "Tier 0" for a customer who is Tier 3 with an Ultimate grant. The name showed blank for
         * the same reason. An agent trusting that panel would refuse a verified customer.
         */
        const [user, wallet, handoffs, tickets] = await Promise.all([
          db.select().from(users).where(eq(users.id, userId)).limit(1),
          pool.query(`SELECT id, balance, currency FROM wallets WHERE user_id = $1`, [userId]),
          pool.query(
            `SELECT reference, status, reason, created_at FROM support_handoffs
              WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5`,
            [userId],
          ),
          pool.query(
            `SELECT reference, status, subject, created_at FROM support_tickets
              WHERE user_id = $1 ORDER BY created_at DESC LIMIT 5`,
            [userId],
          ),
        ]);

        const userRow = user[0];
        if (!userRow) {
          res.status(404).json({ code: "NOT_FOUND", message: "No account with that number." });
          return;
        }

        res.json({
          // Masked server-side, like every other admin read of a customer.
          user: {
            ...maskAdminUser(userRow as any),
            /*
             * The standing the CUSTOMER sees, resolved by the same function that enforces their
             * limits. Without it the console would say "Tier 3" to an agent while the customer's
             * own account screen says "Ultimate", and the agent would quote the wrong ceiling.
             */
            effectiveLimits: effectiveLimitsPayload(userRow as any),
          },
          wallets: wallet.rows,
          recentHandoffs: handoffs.rows,
          recentCases: tickets.rows,
        });
      } catch (err) {
        console.error("[SupportAI] lookup failed:", err);
        res.status(500).json({ message: "Could not look that account up." });
      }
    },
  );

  // ══════════════════════════════════════════════════════════════════════════
  // Admin: training the assistant
  // ══════════════════════════════════════════════════════════════════════════

  app.get("/api/admin/support/kb", isAdminMiddleware, async (_req: any, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT * FROM support_kb_entries ORDER BY is_active DESC, priority DESC, id ASC LIMIT 500`,
      );
      res.json({ entries: rows });
    } catch (err) {
      console.error("[SupportAI] kb list failed:", err);
      res.status(500).json({ message: "Could not load the answer corpus." });
    }
  });

  app.post("/api/admin/support/kb", isAdminMiddleware, async (req: any, res) => {
    try {
      const question = cap(req.body?.question, 500);
      const answer = cap(req.body?.answer, 4000);
      const keywords = cap(req.body?.keywords, 500);
      const category = cap(req.body?.category, 60) || null;
      const priority = Number.isFinite(Number(req.body?.priority)) ? Number(req.body.priority) : 0;

      if (question.length < 3 || answer.length < 3) {
        res.status(400).json({ message: "A question and an answer are both required." });
        return;
      }
      /*
       * Keywords are required, not optional. The question is what an operator reads in the
       * list; the keywords are what actually retrieves the entry. An entry saved without them
       * scores only on incidental word overlap, falls below the match threshold, and is never
       * served — a curated answer that silently does nothing is worse than no entry at all,
       * because somebody believes they have fixed the problem.
       */
      if (keywords.length < 2) {
        res.status(400).json({
          code: "KEYWORDS_REQUIRED",
          message:
            "Add at least one keyword or phrase. Keywords are what match a customer's question — " +
            "without them this answer will never be used.",
        });
        return;
      }

      const { rows } = await pool.query(
        `INSERT INTO support_kb_entries (question, answer, keywords, category, priority, created_by, updated_by)
         VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING *`,
        [question, answer, keywords, category, priority, getUserId(req)],
      );
      res.status(201).json({ entry: rows[0] });
    } catch (err) {
      console.error("[SupportAI] kb create failed:", err);
      res.status(500).json({ message: "Could not save that answer." });
    }
  });

  app.patch(
    "/api/admin/support/kb/:id",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const id = Number(req.params.id);
        if (!Number.isInteger(id)) {
          res.status(400).json({ message: "Invalid id" });
          return;
        }
        const fields: string[] = [];
        const values: any[] = [];
        const set = (col: string, val: any) => {
          values.push(val);
          fields.push(`${col} = $${values.length}`);
        };
        if (req.body?.question !== undefined) set("question", cap(req.body.question, 500));
        if (req.body?.answer !== undefined) set("answer", cap(req.body.answer, 4000));
        if (req.body?.keywords !== undefined) set("keywords", cap(req.body.keywords, 500));
        if (req.body?.category !== undefined) set("category", cap(req.body.category, 60) || null);
        if (req.body?.priority !== undefined) set("priority", Number(req.body.priority) || 0);
        if (req.body?.isActive !== undefined) set("is_active", Boolean(req.body.isActive));
        if (fields.length === 0) {
          res.status(400).json({ message: "Nothing to update" });
          return;
        }
        set("updated_by", getUserId(req));
        fields.push("updated_at = now()");
        values.push(id);

        const { rows } = await pool.query(
          `UPDATE support_kb_entries SET ${fields.join(", ")} WHERE id = $${values.length} RETURNING *`,
          values,
        );
        if (!rows[0]) {
          res.status(404).json({ message: "Not found" });
          return;
        }
        res.json({ entry: rows[0] });
      } catch (err) {
        console.error("[SupportAI] kb update failed:", err);
        res.status(500).json({ message: "Could not update that answer." });
      }
    },
  );

  /**
   * Deactivate rather than delete.
   *
   * `times_served` is the record of what the assistant has been telling customers. Deleting a
   * row destroys the evidence of every answer it gave, which is exactly what somebody
   * investigating a complaint about a wrong answer needs to see.
   */
  app.delete(
    "/api/admin/support/kb/:id",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const { rows } = await pool.query(
          `UPDATE support_kb_entries SET is_active = FALSE, updated_by = $2, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [Number(req.params.id), getUserId(req)],
        );
        if (!rows[0]) {
          res.status(404).json({ message: "Not found" });
          return;
        }
        res.json({ entry: rows[0], deactivated: true });
      } catch (err) {
        console.error("[SupportAI] kb deactivate failed:", err);
        res.status(500).json({ message: "Could not deactivate that answer." });
      }
    },
  );

  /**
   * "If a customer asked this, what would the assistant be given, and why?"
   *
   * The most important endpoint in the training surface. Without it an operator writes an
   * answer, saves it, and has no idea whether it will ever be reached — the feedback loop is a
   * real customer asking a real question, which is far too slow to write a corpus against.
   *
   * Returns the score and the matched terms for every entry, not just the winners, so an
   * operator can see the near-misses. That is what tells them the keyword they need to add.
   */
  app.post(
    "/api/admin/support/kb/preview",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const question = cap(req.body?.question, 500);
        if (question.length < 3) {
          res.status(400).json({ message: "Type a question to test." });
          return;
        }
        const { rows } = await pool.query<KbEntry>(
          `SELECT id, question, answer, keywords, category, priority
             FROM support_kb_entries WHERE is_active = TRUE LIMIT 1000`,
        );
        const { MIN_MATCH_SCORE, MAX_CURATED } = await import("./knowledgeBase.js");
        const scored = rows
          .map((e) => scoreEntry(question, e))
          .sort((a, b) => b.score - a.score)
          .slice(0, 15)
          .map((s, i) => ({
            id: s.entry.id,
            question: s.entry.question,
            answer: s.entry.answer,
            keywords: s.entry.keywords,
            score: s.score,
            matched: s.matched,
            wouldBeUsed: s.score >= MIN_MATCH_SCORE && i < MAX_CURATED,
          }));
        res.json({ question, threshold: MIN_MATCH_SCORE, maxUsed: MAX_CURATED, results: scored });
      } catch (err) {
        console.error("[SupportAI] kb preview failed:", err);
        res.status(500).json({ message: "Could not run that preview." });
      }
    },
  );
}
