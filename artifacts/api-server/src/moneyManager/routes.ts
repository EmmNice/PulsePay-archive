import type { Express } from "express";
import rateLimit from "express-rate-limit";
import { sql } from "drizzle-orm";
import { currentLagosMonth, lagosMonthWindow, parseYmd } from "@workspace/statement-period";

import { db } from "../db.js";
import { financialLimiter } from "../security.js";
import { requirePinForDebit } from "../pinGate.js";
import { requireKycVerified } from "../kyc.js";
import { enforceRecoveryRestriction } from "../cards/obligations.js";
import { fingerprintOf, idempotent } from "../idempotency.js";
import { sharedRateLimitStore } from "../rateLimitStore.js";
import { buildAnalytics, drillDown } from "./analytics.js";
import { advanceDueDate, BILL_CATEGORIES, BILL_FREQUENCIES, validateBill, type BillFrequency } from "./bills.js";
import { buildOverview } from "./overview.js";
import { allocateSalaryEvent } from "./salaryRun.js";
import { planSplits, validatePlan, type RuleInput } from "./salary.js";
import { ensureMoneyManagerSchema } from "./schema.js";
import {
  createBill,
  createCategory,
  deleteBill,
  deleteCategory,
  deleteSalaryPlan,
  getSalaryPlan,
  listBills,
  listCategories,
  loadLedgerRows,
  markBillPaid,
  MoneyManagerInputError,
  pauseAutoAllocation,
  saveSalaryPlan,
  updateBill,
  updateCategory,
  walletFor,
} from "./store.js";

export interface MoneyManagerRouteDeps {
  isAuthenticated: any;
  checkSuspension: any;
  requireNoLockout: any;
  requireService: (controlKey: string) => any;
  getUserId: (req: any) => string;
  /** Middleware chain for the staff analytics route. */
  adminOnly: any[];
}

/** The longest range the analytics screen may ask for in one request. */
const MAX_RANGE_DAYS = 366;

export function registerMoneyManagerRoutes(app: Express, deps: MoneyManagerRouteDeps): void {
  const { isAuthenticated, checkSuspension, requireNoLockout, requireService, getUserId } = deps;
  const service = requireService("money_manager_enabled");
  const base = [isAuthenticated, checkSuspension, service];

  const writeLimiter = rateLimit({
    store: sharedRateLimitStore("money-manager-write"),
    windowMs: 60_000,
    max: 30,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) => getUserId(req) ?? "unauthenticated",
    message: { message: "Too many changes. Please wait a moment." },
  });

  // Moving salary into a Vault goes through the same checks as a Vault deposit.
  const moneyMovement = [
    requireService("vault_enabled"),
    requireKycVerified,
    requireNoLockout,
    financialLimiter,
    enforceRecoveryRestriction(getUserId),
    requirePinForDebit(getUserId, "transfer"),
  ];

  const fail = (res: any, e: any, what: string) => {
    if (e instanceof MoneyManagerInputError) {
      res.status(e.status).json({ message: e.message });
      return;
    }
    console.error(`[MoneyManager] ${what}: ${e?.message ?? e}`);
    res.status(500).json({ message: `Could not ${what}. Please try again.` });
  };

  const idParam = (req: any): number | null => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  /* ── Overview ── */

  app.get("/api/money-manager/overview", ...base, async (req: any, res: any) => {
    try {
      await ensureMoneyManagerSchema();
      const overview = await buildOverview(getUserId(req));
      if (!overview) {
        res.status(404).json({ message: "No wallet found" });
        return;
      }
      res.json(overview);
    } catch (e) {
      fail(res, e, "load Money Manager");
    }
  });

  /* ── Analytics ── */

  /** `from`/`to` as YYYY-MM-DD (Lagos days, inclusive); this month when absent. */
  function readRange(query: any): { from: Date; until: Date } | string {
    const month = currentLagosMonth();
    const fallback = lagosMonthWindow(month.year, month.month);
    if (!query.from && !query.to) return { from: fallback.from, until: fallback.until };
    const from = parseYmd(query.from);
    const to = parseYmd(query.to);
    if (!from || !to) return "Choose a start and end date.";
    const fromAt = new Date(Date.UTC(from.year, from.month - 1, from.day) - 60 * 60_000);
    const until = new Date(Date.UTC(to.year, to.month - 1, to.day + 1) - 60 * 60_000);
    if (until <= fromAt) return "The end date must be on or after the start date.";
    if (until.getTime() - fromAt.getTime() > MAX_RANGE_DAYS * 86_400_000) return "Choose a range of a year or less.";
    return { from: fromAt, until };
  }

  app.get("/api/money-manager/analytics", ...base, async (req: any, res: any) => {
    try {
      const range = readRange(req.query);
      if (typeof range === "string") {
        res.status(400).json({ message: range });
        return;
      }
      const userId = getUserId(req);
      const wallet = await walletFor(userId);
      if (!wallet) {
        res.status(404).json({ message: "No wallet found" });
        return;
      }
      const rows = await loadLedgerRows(wallet.id, range.from, 5000);
      const granularity = req.query.granularity === "month" ? "month" : req.query.granularity === "day" ? "day" : undefined;
      res.json(buildAnalytics({ rows, customCategories: await listCategories(userId), from: range.from, until: range.until, granularity }));
    } catch (e) {
      fail(res, e, "load your analytics");
    }
  });

  app.get("/api/money-manager/transactions", ...base, async (req: any, res: any) => {
    try {
      const range = readRange(req.query);
      if (typeof range === "string") {
        res.status(400).json({ message: range });
        return;
      }
      const userId = getUserId(req);
      const wallet = await walletFor(userId);
      if (!wallet) {
        res.status(404).json({ message: "No wallet found" });
        return;
      }
      const category = typeof req.query.category === "string" ? req.query.category.slice(0, 40) : null;
      const bucket = typeof req.query.bucket === "string" && /^\d{4}-\d{2}(-\d{2})?$/.test(req.query.bucket) ? req.query.bucket : null;
      const rows = await loadLedgerRows(wallet.id, range.from, 5000);
      res.json({
        transactions: drillDown({ rows, customCategories: await listCategories(userId), from: range.from, until: range.until, category, bucket }),
      });
    } catch (e) {
      fail(res, e, "load those transactions");
    }
  });

  /* ── Custom categories ── */

  app.get("/api/money-manager/categories", ...base, async (req: any, res: any) => {
    try {
      res.json({ categories: await listCategories(getUserId(req)) });
    } catch (e) {
      fail(res, e, "load your categories");
    }
  });

  app.post("/api/money-manager/categories", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      res.status(201).json(await createCategory(getUserId(req), req.body ?? {}));
    } catch (e) {
      fail(res, e, "save the category");
    }
  });

  app.put("/api/money-manager/categories/:id", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      const id = idParam(req);
      const updated = id ? await updateCategory(getUserId(req), id, req.body ?? {}) : null;
      if (!updated) {
        res.status(404).json({ message: "Category not found" });
        return;
      }
      res.json(updated);
    } catch (e) {
      fail(res, e, "save the category");
    }
  });

  app.delete("/api/money-manager/categories/:id", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      const id = idParam(req);
      if (!id || !(await deleteCategory(getUserId(req), id))) {
        res.status(404).json({ message: "Category not found" });
        return;
      }
      res.json({ ok: true });
    } catch (e) {
      fail(res, e, "remove the category");
    }
  });

  /* ── Bills ── */

  const readBill = (body: any) => {
    const problem = validateBill(body ?? {});
    if (problem) throw new MoneyManagerInputError(problem);
    return {
      name: String(body.name).trim(),
      category: String(body.category),
      amount: Math.round(Number(body.amount) * 100) / 100,
      frequency: body.frequency as BillFrequency,
      nextDueDate: String(body.nextDueDate),
      remindDays: body.remindDays === undefined ? 2 : Number(body.remindDays),
    };
  };

  app.get("/api/money-manager/bills", ...base, async (req: any, res: any) => {
    try {
      res.json({ bills: await listBills(getUserId(req)), categories: BILL_CATEGORIES, frequencies: BILL_FREQUENCIES });
    } catch (e) {
      fail(res, e, "load your bills");
    }
  });

  app.post("/api/money-manager/bills", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      res.status(201).json(await createBill(getUserId(req), readBill(req.body)));
    } catch (e) {
      fail(res, e, "save the bill");
    }
  });

  app.put("/api/money-manager/bills/:id", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      const id = idParam(req);
      const bill = readBill(req.body);
      const updated = id ? await updateBill(getUserId(req), id, { ...bill, isActive: req.body?.isActive !== false }) : null;
      if (!updated) {
        res.status(404).json({ message: "Bill not found" });
        return;
      }
      res.json(updated);
    } catch (e) {
      fail(res, e, "save the bill");
    }
  });

  app.post("/api/money-manager/bills/:id/paid", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      const userId = getUserId(req);
      const id = idParam(req);
      const bill = id ? (await listBills(userId)).find((b) => b.id === id) : undefined;
      if (!bill) {
        res.status(404).json({ message: "Bill not found" });
        return;
      }
      const next = advanceDueDate(bill.nextDueDate, bill.frequency, Number(bill.nextDueDate.slice(8, 10)));
      const updated = await markBillPaid(userId, bill.id, bill.nextDueDate, next, new Date());
      // Nothing updated means it was already marked for this due date: return the current state.
      res.json(updated ?? (await listBills(userId)).find((b) => b.id === id));
    } catch (e) {
      fail(res, e, "mark the bill as paid");
    }
  });

  app.delete("/api/money-manager/bills/:id", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      const id = idParam(req);
      if (!id || !(await deleteBill(getUserId(req), id))) {
        res.status(404).json({ message: "Bill not found" });
        return;
      }
      res.json({ ok: true });
    } catch (e) {
      fail(res, e, "remove the bill");
    }
  });

  /* ── Salary ── */

  const readPlan = (body: any) => {
    const plan = {
      employerName: String(body?.employerName ?? "").trim() || null,
      expectedAmount: Math.round(Number(body?.expectedAmount) * 100) / 100,
      expectedDay: Number(body?.expectedDay),
      autoAllocate: body?.autoAllocate === true,
    };
    const rules: RuleInput[] = (Array.isArray(body?.rules) ? body.rules : []).map((r: any) => ({
      label: String(r?.label ?? "").trim(),
      destination: r?.destination === "vault" ? "vault" : "set_aside",
      vaultId: r?.destination === "vault" && Number.isInteger(Number(r?.vaultId)) ? Number(r.vaultId) : null,
      mode: r?.mode === "fixed" ? "fixed" : "percent",
      value: Math.round(Number(r?.value) * 100) / 100,
    }));
    const problem = validatePlan(plan, rules);
    if (problem) throw new MoneyManagerInputError(problem);
    return { plan, rules };
  };

  /** Every Vault named in the rules must belong to this customer and still be open. */
  const checkVaults = async (userId: string, rules: RuleInput[]) => {
    const ids = [...new Set(rules.filter((r) => r.destination === "vault").map((r) => r.vaultId!))];
    if (!ids.length) return;
    const r = await db.execute(sql`
      SELECT id FROM vault_savings WHERE user_id = ${userId} AND is_broken = false
        AND id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
    `);
    if ((r.rows as any[]).length !== ids.length) throw new MoneyManagerInputError("One of the chosen Vaults is no longer open.");
  };

  app.post("/api/money-manager/salary/preview", ...base, async (req: any, res: any) => {
    try {
      const { plan, rules } = readPlan(req.body);
      res.json(planSplits(plan.expectedAmount, rules.map((r, i) => ({ ...r, id: i + 1, position: i }))));
    } catch (e) {
      fail(res, e, "work out the split");
    }
  });

  // Turning automatic splitting on authorises future money movement, so it needs the PIN.
  const pinWhenAutomatic = (req: any, res: any, next: any) => {
    if (req.body?.autoAllocate !== true) return next();
    const chain = [...moneyMovement];
    const step = (i: number): void => {
      if (i >= chain.length) return next();
      chain[i](req, res, (err?: any) => (err ? next(err) : step(i + 1)));
    };
    step(0);
  };

  app.put("/api/money-manager/salary", ...base, writeLimiter, pinWhenAutomatic, async (req: any, res: any) => {
    try {
      const userId = getUserId(req);
      const { plan, rules } = readPlan(req.body);
      await checkVaults(userId, rules);
      // Reaching here with autoAllocate on means the PIN chain above passed.
      res.json(await saveSalaryPlan(userId, plan, rules, plan.autoAllocate));
    } catch (e) {
      fail(res, e, "save your salary plan");
    }
  });

  app.post("/api/money-manager/salary/pause", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      await pauseAutoAllocation(getUserId(req));
      res.json(await getSalaryPlan(getUserId(req)));
    } catch (e) {
      fail(res, e, "pause automatic splitting");
    }
  });

  app.delete("/api/money-manager/salary", ...base, writeLimiter, async (req: any, res: any) => {
    try {
      await deleteSalaryPlan(getUserId(req));
      res.json({ ok: true });
    } catch (e) {
      fail(res, e, "remove your salary plan");
    }
  });

  app.post(
    "/api/money-manager/salary/events/:id/allocate",
    isAuthenticated,
    idempotent("money-manager.salary.allocate", fingerprintOf({ params: ["id"] })),
    checkSuspension,
    service,
    ...moneyMovement,
    async (req: any, res: any) => {
      try {
        const id = idParam(req);
        const result = id ? await allocateSalaryEvent(id, { confirmedByCustomer: true, userId: getUserId(req) }) : null;
        if (!result) {
          res.status(404).json({ message: "Salary not found" });
          return;
        }
        res.json(result);
      } catch (e) {
        fail(res, e, "split your salary");
      }
    },
  );

  /* ── Staff analytics: counts only, never a customer's figures ── */

  app.get("/api/admin/money-manager/summary", ...deps.adminOnly, async (_req: any, res: any) => {
    try {
      await ensureMoneyManagerSchema();
      const r = await db.execute(sql`
        SELECT
          (SELECT count(*)::int FROM mm_salary_plans) AS salary_plans,
          (SELECT count(*)::int FROM mm_salary_plans WHERE auto_allocate) AS automatic_plans,
          (SELECT count(DISTINCT user_id)::int FROM mm_bills WHERE is_active) AS customers_tracking_bills,
          (SELECT count(*)::int FROM mm_bills WHERE is_active) AS active_bills,
          (SELECT count(DISTINCT user_id)::int FROM mm_categories) AS customers_with_categories
      `);
      const events = await db.execute(sql`
        SELECT status, count(*)::int AS n, COALESCE(sum(amount), 0) AS total
        FROM mm_salary_events WHERE received_at > now() - interval '30 days' GROUP BY status
      `);
      const splits = await db.execute(sql`
        SELECT a.status, count(*)::int AS n, COALESCE(sum(a.amount), 0) AS total
        FROM mm_salary_allocations a JOIN mm_salary_events e ON e.id = a.event_id
        WHERE e.received_at > now() - interval '30 days' GROUP BY a.status
      `);
      const shape = (rows: any[]) =>
        Object.fromEntries(rows.map((x) => [String(x.status), { count: Number(x.n), amount: Number(x.total) || 0 }]));
      res.json({
        totals: (r.rows as any[])[0] ?? {},
        last30Days: { salaries: shape(events.rows as any[]), splits: shape(splits.rows as any[]) },
      });
    } catch (e) {
      fail(res, e, "load the Money Manager summary");
    }
  });
}
