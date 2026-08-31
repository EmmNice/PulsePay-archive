/**
 * Rendering one turn of a Fin conversation.
 *
 * ## The problem this solves
 *
 * Fin answers financial questions, and financial answers are mostly *tables*: a
 * category and an amount, repeated. Rendered as prose inside one bubble, a spending
 * breakdown becomes a wall the customer has to parse — and the amounts, which are
 * the entire point, end up scattered mid-sentence at different horizontal positions.
 *
 * So a bullet of the shape `- **Electricity:** ₦2,000.00` is not rendered as a
 * bullet. It becomes a row with the label left and the amount right-aligned, which
 * is how every bank statement in the world presents the same information, and it
 * makes a column of figures scannable and comparable at a glance.
 *
 * ## Deliberately not a markdown library
 *
 * Fin's formatting instructions permit bold, hyphen bullets and nothing else — no
 * tables, no headings, no code. Pulling in a markdown renderer would add weight and
 * an XSS surface to interpret syntax Fin is told not to emit, and it would render
 * the amount rows as plain bullets anyway.
 */
import { Check, Copy } from "lucide-react";

import { FinMark } from "@/components/brand/AssistMark";
import { FinActions, type FinAction } from "@/features/fin/FinActions";
import { cn } from "@/lib/utils";

export interface FinMessageModel {
  role: "user" | "assistant";
  text: string;
  ts: number;
  degraded?: boolean;
  /** True while this turn is still being delivered to the server. */
  sending?: boolean;
  /** Set when the send failed, so the row can say so. */
  failed?: boolean;
  /**
   * Things the customer can confirm, proposed by the server for this turn.
   *
   * Deliberately NOT persisted with the conversation: `appendTurn` stores role and text only,
   * so reopening a thread shows the reply without the buttons. That is the honest behaviour —
   * a proposal was parsed from one message at one moment against the balance at that moment,
   * and offering it again days later would be offering a figure nobody re-checked.
   */
  actions?: FinAction[];
}

/** `**Electricity:** ₦2,000.00` → label + amount. */
const AMOUNT_ROW = /^[-*]\s+(?:\*\*)?([^*:]{1,48}?)(?:\*\*)?\s*:\s*(?:\*\*)?\s*([₦$][\d,]+(?:\.\d{2})?)(?:\*\*)?\s*$/;

/** A plain hyphen bullet with no amount. */
const PLAIN_BULLET = /^[-*]\s+(.*)$/;

/** Inline `**bold**`, the only inline syntax Fin is allowed to use. */
function withBold(text: string, keyPrefix: string) {
  return text.split(/\*\*(.+?)\*\*/g).map((part, i) =>
    i % 2 === 1 ? (
      <strong key={`${keyPrefix}-b${i}`} className="font-semibold">
        {part}
      </strong>
    ) : (
      part
    ),
  );
}

type Block =
  | { kind: "text"; lines: string[] }
  | { kind: "rows"; rows: { label: string; amount: string }[] }
  | { kind: "bullets"; items: string[] };

/**
 * Group the reply into blocks.
 *
 * Consecutive amount rows become one table so they share an alignment column —
 * emitting each as its own element would let their amounts drift apart.
 */
export function parseFinBlocks(text: string): Block[] {
  const blocks: Block[] = [];

  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    const amountMatch = line.match(AMOUNT_ROW);

    if (amountMatch) {
      const row = { label: amountMatch[1].trim(), amount: amountMatch[2].trim() };
      const last = blocks[blocks.length - 1];
      if (last?.kind === "rows") last.rows.push(row);
      else blocks.push({ kind: "rows", rows: [row] });
      continue;
    }

    const bulletMatch = line.match(PLAIN_BULLET);
    if (bulletMatch) {
      const item = bulletMatch[1].trim();
      const last = blocks[blocks.length - 1];
      if (last?.kind === "bullets") last.items.push(item);
      else blocks.push({ kind: "bullets", items: [item] });
      continue;
    }

    if (!line.trim()) {
      // A blank line closes the current block so a following paragraph is separate.
      if (blocks.length && blocks[blocks.length - 1].kind !== "text") continue;
      const last = blocks[blocks.length - 1];
      if (last?.kind === "text" && last.lines[last.lines.length - 1] !== "") last.lines.push("");
      continue;
    }

    const last = blocks[blocks.length - 1];
    if (last?.kind === "text") last.lines.push(line);
    else blocks.push({ kind: "text", lines: [line] });
  }

  return blocks;
}

function BlockList({ blocks }: { blocks: Block[] }) {
  return (
    <>
      {blocks.map((block, bi) => {
        if (block.kind === "rows") {
          return (
            <div key={bi} className="my-2 -mx-0.5 divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60">
              {block.rows.map((row, ri) => (
                <div key={ri} className="flex items-center justify-between gap-3 px-3 py-2">
                  <span className="min-w-0 truncate text-sm text-muted-foreground">{row.label}</span>
                  {/*
                    * Tabular figures so the digits occupy identical widths and a
                    * column of amounts lines up. Without it, 1 is narrower than 8
                    * and the decimal points wander.
                    */}
                  <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                    {row.amount}
                  </span>
                </div>
              ))}
            </div>
          );
        }

        if (block.kind === "bullets") {
          return (
            <ul key={bi} className="my-1.5 space-y-1">
              {block.items.map((item, ii) => (
                <li key={ii} className="flex gap-2">
                  <span className="mt-[0.45rem] h-1 w-1 shrink-0 rounded-full bg-current opacity-40" />
                  <span className="min-w-0">{withBold(item, `${bi}-${ii}`)}</span>
                </li>
              ))}
            </ul>
          );
        }

        return (
          <div key={bi} className="space-y-1.5">
            {block.lines.map((line, li) =>
              line ? <p key={li}>{withBold(line, `${bi}-${li}`)}</p> : null,
            )}
          </div>
        );
      })}
    </>
  );
}

function timeLabel(ts: number): string {
  return new Date(ts).toLocaleTimeString("en-NG", { hour: "2-digit", minute: "2-digit" });
}

export function FinMessage({
  message,
  copied,
  onCopy,
  onConfirmAction,
}: {
  message: FinMessageModel;
  copied: boolean;
  onCopy: () => void;
  /** Confirm the action at this index. Omitted where confirmation is not offered. */
  onConfirmAction?: (index: number) => void;
}) {
  const isUser = message.role === "user";
  const blocks = parseFinBlocks(message.text);

  return (
    <div
      className={cn("flex w-full gap-2", isUser ? "justify-end" : "justify-start")}
      data-testid="fin-message"
      data-fin-role={message.role}
    >
      {!isUser && (
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary-surface">
          <FinMark className="h-3.5 w-3.5 text-primary" size={14} />
        </div>
      )}

      {/* max-w in ch rather than % so a line length stays readable on a tablet. */}
      <div className={cn("flex min-w-0 max-w-[min(88%,46ch)] flex-col", isUser && "items-end")}>
        <div
          className={cn(
            "w-full px-3.5 py-2.5 text-sm leading-relaxed",
            isUser
              ? "rounded-2xl rounded-br-md bg-primary-fill text-primary-foreground"
              : /*
                 * `raised`, not `card`.
                 *
                 * On the coral canvas, `bg-card` (#FBE8E5) against `bg-background`
                 * (#FFF6F5) is a 2% lightness step: on a phone the assistant's replies
                 * read as unbordered text floating on the page rather than as cards, and
                 * a screenshot of the conversation showed pink on pink. `raised`
                 * (#F5DAD6) is the next level of the same three-step scale, so the
                 * bubble is legibly a surface without introducing a colour the system
                 * does not have.
                 */
                "rounded-2xl rounded-bl-md border border-card-border bg-raised text-raised-foreground shadow-e1",
            message.sending && "opacity-70",
            message.failed && "border-destructive/50",
          )}
        >
          <BlockList blocks={blocks} />
        </div>

        <div className={cn("mt-1 flex items-center gap-2 px-1", isUser && "flex-row-reverse")}>
          <span className="text-micro tabular-nums text-muted-foreground/70">
            {message.sending ? "Sending…" : timeLabel(message.ts)}
          </span>

          {message.failed && <span className="text-micro text-destructive">Not delivered</span>}

          {!isUser && !message.sending && (
            <button
              type="button"
              onClick={onCopy}
              /*
               * A full 44px target that does not add 44px to the row.
               *
               * The previous attempt was `-my-2 py-2`, which the comment claimed was a
               * 44px target and which measured 30px in the browser: 14px of line box
               * plus 8px of padding either side. `min-h-tap` states the height the
               * guideline actually asks for, and the negative margin above and below
               * cancels it out of the flow so the timestamp row keeps its visual
               * height.
               */
              className="-my-3 flex min-h-tap items-center gap-1 text-micro text-muted-foreground/70 transition-colors hover:text-foreground"
              aria-label="Copy this reply"
            >
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copied ? "Copied" : "Copy"}
            </button>
          )}

          {message.degraded && <span className="text-micro text-warning">from your records</span>}
        </div>

        {/*
          Below the reply and the meta row, inside the message column so the cards align with
          the bubble rather than the full width of the scroller.

          Only for assistant turns, and only when a confirm handler was supplied — a read-only
          rendering of a past thread has no business offering to write records.
        */}
        {!isUser && onConfirmAction && message.actions?.length ? (
          <FinActions actions={message.actions} onConfirm={onConfirmAction} />
        ) : null}
      </div>
    </div>
  );
}
