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

const REF_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
function generateHandoffReference(): string {
  let out = "";
  for (let i = 0; i < 6; i++) out += REF_ALPHABET[Math.floor(Math.random() * REF_ALPHABET.length)];
  return `HO-${out}`;
}

const HANDOFF_STATUSES = ["WAITING", "CLAIMED", "RESOLVED", "CANCELLED"] as const;
type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

function normaliseAccountNumber(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "");
  return digits.length === 10 ? digits : null;
}

function cap(value: unknown, max: number): string {
  return String(value ?? "").trim().slice(0, max);
}

export function registerSupportAiRoutes(app: Express, deps: Deps): void {
  const { isAuthenticated, isAdminMiddleware, getUserId } = deps;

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

      const existing = await pool.query<{ reference: string }>(
        `SELECT reference FROM support_handoffs
          WHERE user_id = $1 AND status IN ('WAITING','CLAIMED')
          ORDER BY created_at DESC LIMIT 1`,
        [userId],
      );
      if (existing.rows[0]) {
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
            contact: { name: [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || undefined, email },
          },
          {
            type: "customer",
            id: userId,
            name: [user?.firstName, user?.lastName].filter(Boolean).join(" ").trim() || user?.email || "Customer",
          },
        );

        if (ticket) {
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

  app.get(
    "/api/admin/support/handoffs",
    isAdminMiddleware,
    async (req: any, res) => {
      try {
        const status = String(req.query.status ?? "").trim().toUpperCase();
        const filtered = (HANDOFF_STATUSES as readonly string[]).includes(status);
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
          user: {
            ...maskAdminUser(userRow as any),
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
