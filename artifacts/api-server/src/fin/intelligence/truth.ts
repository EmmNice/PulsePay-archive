/*
 * Fin's reply check.
 *
 * Before a reply leaves the server it is read for two things that must never reach a customer:
 *   - a naira figure that is not in anything Fin was given (their records, the calculated analysis,
 *     the verified knowledge, or their own message);
 *   - a claim that something was done ("I've created your budget") when nothing was.
 *
 * The check is deliberately mechanical. It does not judge whether advice is good; the benchmark
 * does that. It only guarantees that the numbers and the claims of success are traceable.
 */

import { extractAmounts } from "./extract.js";

export interface TruthReport {
  ok: boolean;
  /** Naira figures in the reply that match nothing Fin was given. */
  unverifiedFigures: number[];
  /** Sentences that claim an action happened. */
  falseSuccessClaims: string[];
  checkedFigures: number;
}

const MONEY_RE = /(?:₦|\bN(?=\d)|\bNGN\s?)\s?(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)\s*(k|m|million|thousand|billion|bn)?\b/g;

function scale(s: string | undefined): number {
  switch ((s ?? "").toLowerCase()) {
    case "k":
    case "thousand":
      return 1_000;
    case "m":
    case "million":
      return 1_000_000;
    case "bn":
    case "billion":
      return 1_000_000_000;
    default:
      return 1;
  }
}

/** Every naira amount written with a currency mark. */
export function moneyFigures(text: string): number[] {
  const out: number[] = [];
  for (const m of String(text ?? "").matchAll(MONEY_RE)) {
    const v = Number(m[1]!.replace(/,/g, "")) * scale(m[2]);
    if (Number.isFinite(v)) out.push(Math.round(v * 100) / 100);
  }
  return out;
}

/**
 * Whether `figure` is one of `allowed`. Exact to the kobo, or a recognisable rounding: a figure
 * rounded to the nearest ₦100, ₦1,000, ₦10,000 or ₦100,000, within 3% of an allowed value.
 */
export function figureIsAllowed(figure: number, allowed: ReadonlySet<number> | readonly number[]): boolean {
  const list = allowed instanceof Set ? [...allowed] : (allowed as readonly number[]);
  if (figure === 0) return true;
  for (const a of list) {
    if (Math.abs(figure - a) < 0.01) return true;
    if (Math.abs(Math.round(a) - figure) < 0.01) return true;
    const magnitude = Math.abs(a);
    if (magnitude >= 1000) {
      for (const step of [100, 1_000, 10_000, 100_000, 1_000_000]) {
        if (step > magnitude) break;
        if (Math.round(a / step) * step === figure || Math.ceil(a / step) * step === figure || Math.floor(a / step) * step === figure) {
          if (Math.abs(figure - a) <= magnitude * 0.03) return true;
        }
      }
    }
  }
  return false;
}

const SUCCESS_RE =
  /\b(?:i(?:'ve| have)|i just|we(?:'ve| have)|fin has|it(?:'s| is) (?:now )?(?:been )?)\s*(?:successfully\s+)?(?:created|set up|added|saved|moved|transferred|sent|paid|updated|changed|deleted|removed|started tracking|recorded|scheduled|opened|locked|booked)\b[^.!?\n]*/gi;

export function successClaims(text: string): string[] {
  return [...String(text ?? "").matchAll(SUCCESS_RE)].map((m) => m[0].trim());
}

export function verifyReply(params: {
  reply: string;
  /** Every source Fin was given, as text: the system prompt (records and analysis) and the customer's message. */
  groundingText: string[];
  /** What the customer wrote. Read with their shorthand too: "3k", "1.2m" and "250,000 naira" are amounts. */
  customerText?: string[];
  /** Figures computed for this turn, which may not appear verbatim in the text. */
  extraFigures?: readonly number[];
  /** Whether the backend has confirmed any action in this conversation. */
  hasConfirmedActions: boolean;
}): TruthReport {
  const allowed = new Set<number>(params.extraFigures ?? []);
  for (const text of params.groundingText) {
    for (const f of moneyFigures(text)) allowed.add(f);
    // Plain numbers in the records are naira too ("12500.00" in a transaction row).
    for (const m of text.matchAll(/(?<![\w.])(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d{4,}(?:\.\d{1,2})?)(?![\w%])/g)) {
      const v = Number(m[1]!.replace(/,/g, ""));
      if (Number.isFinite(v)) allowed.add(Math.round(v * 100) / 100);
    }
  }
  for (const text of params.customerText ?? []) {
    for (const a of extractAmounts(text)) allowed.add(Math.round(a.value * 100) / 100);
  }
  const figures = moneyFigures(params.reply);
  const unverified = figures.filter((f) => !figureIsAllowed(f, allowed));
  const claims = params.hasConfirmedActions ? [] : successClaims(params.reply);
  return {
    ok: unverified.length === 0 && claims.length === 0,
    unverifiedFigures: [...new Set(unverified)],
    falseSuccessClaims: claims,
    checkedFigures: figures.length,
  };
}

/** The note sent back to the model when its draft fails the check. */
export function correctionNote(report: TruthReport): string {
  const parts: string[] = [];
  if (report.unverifiedFigures.length) {
    parts.push(
      `Your draft used ${report.unverifiedFigures.map((f) => `₦${f.toLocaleString("en-NG")}`).join(", ")}, which ` +
        `${report.unverifiedFigures.length === 1 ? "is" : "are"} not in the customer's records or the analysis. ` +
        `Rewrite the reply using only figures that appear there. If a figure you need is not there, say you cannot work it out yet or ask for what is missing.`,
    );
  }
  if (report.falseSuccessClaims.length) {
    parts.push("Your draft said something was done, but nothing has been carried out. Do not claim any action happened.");
  }
  return parts.join(" ");
}
