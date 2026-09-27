import { Check, Copy } from "lucide-react";

import { FinMark } from "@/components/brand/AssistMark";
import {
  FinActions,
  FinDestinations,
  type FinAction,
  type FinDestination,
} from "@/features/fin/FinActions";
import { cn } from "@/lib/utils";

export interface FinMessageModel {
  role: "user" | "assistant";
  text: string;
  ts: number;
  degraded?: boolean;
  sending?: boolean;
  failed?: boolean;
  actions?: FinAction[];
  /**
   * Screens offered alongside this reply. Separate from `actions` because nothing here executes.
   *
   * Every element of `actions` is confirmed by POSTing its endpoint. These are navigation only.
   */
  destinations?: FinDestination[];
}

const AMOUNT_ROW = /^[-*]\s+(?:\*\*)?([^*:]{1,48}?)(?:\*\*)?\s*:\s*(?:\*\*)?\s*([₦$][\d,]+(?:\.\d{2})?)(?:\*\*)?\s*$/;

const PLAIN_BULLET = /^[-*]\s+(.*)$/;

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
                  {}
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

      {}
      <div className={cn("flex min-w-0 max-w-[min(88%,46ch)] flex-col", isUser && "items-end")}>
        <div
          className={cn(
            "w-full px-3.5 py-2.5 text-sm leading-relaxed",
            isUser
              ? "rounded-2xl rounded-br-md bg-primary-fill text-primary-foreground"
              :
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
              className="-my-3 flex min-h-tap items-center gap-1 text-micro text-muted-foreground/70 transition-colors hover:text-foreground"
              aria-label="Copy this reply"
            >
              {copied ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
              {copied ? "Copied" : "Copy"}
            </button>
          )}

          {message.degraded && <span className="text-micro text-warning">from your records</span>}
        </div>

        {}
        {!isUser && onConfirmAction && message.actions?.length ? (
          <FinActions actions={message.actions} onConfirm={onConfirmAction} />
        ) : null}

        {!isUser && message.destinations?.length ? (
          <FinDestinations destinations={message.destinations} />
        ) : null}
      </div>
    </div>
  );
}
