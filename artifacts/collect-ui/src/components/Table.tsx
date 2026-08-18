/**
 * Data table.
 *
 * A real `<table>`, not a grid of divs. A screen reader announces "row 3 of 12, Amount,
 * ₦5,102.00" only if the semantics are actually there, and a merchant scanning a transaction
 * list is precisely the user who needs that.
 *
 * DESIGN DECISIONS WORTH STATING
 *
 *   · Numeric columns are right-aligned with tabular figures, so amounts align on the decimal
 *     point. This is why a finance table looks professional or does not.
 *   · Every table takes a `caption`, visually hidden by default. An unlabelled table in a
 *     dashboard of six tables is unnavigable non-visually.
 *   · Horizontal overflow is a scroll container that is itself focusable and labelled, so a
 *     keyboard user can actually reach the scrolled-off columns on a narrow screen.
 *   · There is no built-in sorting. Sorting a page of results client-side sorts only that page,
 *     which silently lies about "the largest payment". Ordering belongs to the API.
 *   · There is deliberately NO whole-row click handler. A clickable `<tr>` is reachable only
 *     by mouse — it takes no focus and responds to no key — and bolting `tabIndex`/`role` onto
 *     a table row to compensate breaks the row semantics a screen reader depends on. When a
 *     row needs to lead somewhere, put a real link in its first cell: that is focusable,
 *     announced, opens in a new tab on middle-click, and needs no explanation. An earlier
 *     version of this component offered `onRowClick`; it was removed in the accessibility pass
 *     because shipping a keyboard-inaccessible affordance in a design system guarantees it
 *     spreads.
 */
import type { ReactNode, ThHTMLAttributes } from "react";
import { variantClass } from "../lib/cx.js";

export interface Column<Row> {
  readonly key: string;
  readonly header: ReactNode;
  /** `numeric` right-aligns and applies tabular figures. Use it for every amount. */
  readonly align?: "start" | "end";
  /** Hide below the medium breakpoint, for a column that is not essential on a phone. */
  readonly hideOnMobile?: boolean;
  readonly width?: string;
  readonly cell: (row: Row) => ReactNode;
}

export interface TableProps<Row> {
  /** Describes the table for assistive technology. Required — see the note above. */
  readonly caption: string;
  /** Show the caption visually as well. Off by default, since a Card usually titles it. */
  readonly showCaption?: boolean;
  readonly columns: readonly Column<Row>[];
  readonly rows: readonly Row[];
  readonly rowKey: (row: Row, index: number) => string;
  readonly density?: "default" | "compact";
  /** Marks a row as de-emphasised, e.g. a revoked key. */
  readonly rowMuted?: (row: Row) => boolean;
  readonly className?: string;
}

export function Table<Row>({
  caption,
  showCaption = false,
  columns,
  rows,
  rowKey,
  density = "default",
  rowMuted,
  className,
}: TableProps<Row>) {
  return (
    <div
      className="pp-table-scroll"
      // Focusable and labelled so a keyboard user can scroll to columns that overflow on a
      // narrow viewport. Without this, off-screen columns are simply unreachable.
      tabIndex={0}
      role="region"
      aria-label={caption}
    >
      <table className={variantClass("pp-table", { density }, className)}>
        <caption className={showCaption ? "pp-table__caption" : "pp-sr-only"}>{caption}</caption>
        <thead>
          <tr>
            {columns.map((column) => (
              <TableHeader
                key={column.key}
                align={column.align}
                hideOnMobile={column.hideOnMobile}
                style={column.width ? { width: column.width } : undefined}
              >
                {column.header}
              </TableHeader>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, index) => (
            <tr
              key={rowKey(row, index)}
              className={variantClass("pp-table__row", { muted: rowMuted?.(row) ?? false })}
            >
              {columns.map((column) => (
                <td
                  key={column.key}
                  className={variantClass("pp-table__cell", {
                    align: column.align === "end" ? "end" : "default",
                    "hide-mobile": column.hideOnMobile ?? false,
                  })}
                >
                  {column.cell(row)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TableHeader({
  align,
  hideOnMobile,
  children,
  ...rest
  // The native `align` attribute on <th> is deprecated and typed far more narrowly than our
  // alignment prop, so it is omitted and ours takes the name. Alignment is applied by class.
}: Omit<ThHTMLAttributes<HTMLTableCellElement>, "align"> & {
  readonly align?: "start" | "end";
  readonly hideOnMobile?: boolean;
}) {
  return (
    <th
      // `scope="col"` is what lets a screen reader say "Amount: ₦5,102.00" when reading a cell
      // instead of reading a bare number with no idea which column it belongs to.
      scope="col"
      className={variantClass("pp-table__header", {
        align: align === "end" ? "end" : "default",
        "hide-mobile": hideOnMobile ?? false,
      })}
      {...rest}
    >
      {children}
    </th>
  );
}

/** A secondary line inside a cell — a reference under a customer's email. */
export function CellMeta({ children }: { readonly children: ReactNode }) {
  return <span className="pp-table__meta">{children}</span>;
}

/** A monospace identifier — a payment id, a key's last four characters. */
export function CellCode({ children }: { readonly children: ReactNode }) {
  return <code className="pp-table__code">{children}</code>;
}
