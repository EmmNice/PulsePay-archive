/**
 * The list scaffold every table screen uses.
 *
 * Fifteen list surfaces would otherwise repeat the same loading, empty, forbidden, paging
 * and environment handling fifteen times — and the copy that got it subtly wrong would be
 * the one an operator relied on during an incident.
 *
 * PAGING IS KEYSET, NOT OFFSET
 *
 * The API returns `nextCursor`, and this component keeps a STACK of cursors rather than a
 * page number. That is what makes "back" correct: with an offset an insert between two
 * requests shifts every subsequent page, so an operator paging through a discrepancy queue
 * can skip the row they were looking for. The stack means each page is anchored to a row
 * that was actually seen.
 *
 * FILTER CHANGES RESET PAGING
 *
 * A cursor belongs to one filter set. Keeping it across a filter change would ask the API
 * for "the page after row 812" in a result that no longer contains row 812, which returns
 * a plausible-looking but arbitrary window.
 */
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { Button, Card, type Column, Table } from "@workspace/collect-ui";
import { ChevronLeft, ChevronRight, RotateCw } from "lucide-react";
import type { AdminList } from "../lib/api.js";
import { useResource } from "../lib/useResource.js";
import { NoRows, ResourceView } from "./PageState.js";

export interface DataTableProps<Row> {
  readonly endpoint: string;
  readonly caption: string;
  readonly columns: readonly Column<Row>[];
  readonly rowKey: (row: Row, index: number) => string;
  /** Filter values, already normalised. Empty strings are dropped by the client. */
  readonly filters?: Readonly<Record<string, string | number | boolean | undefined>>;
  /** Rendered above the table — search boxes, selects. */
  readonly controls?: ReactNode;
  readonly title?: ReactNode;
  readonly description?: ReactNode;
  readonly emptyTitle: string;
  readonly emptyDescription?: string;
  readonly rowMuted?: (row: Row) => boolean;
  /** Bumping this forces a reload — used after an action mutates a row. */
  readonly refreshToken?: number;
  /** Rendered when the API attaches an explanatory `note` to the list. */
  readonly showNote?: boolean;
}

export function DataTable<Row>({
  endpoint,
  caption,
  columns,
  rowKey,
  filters = {},
  controls,
  title,
  description,
  emptyTitle,
  emptyDescription,
  rowMuted,
  refreshToken = 0,
  showNote = true,
}: DataTableProps<Row>) {
  /** Cursors already consumed. The last entry is the current page's anchor. */
  const [cursors, setCursors] = useState<readonly number[]>([]);
  const filterKey = JSON.stringify(filters);

  // A cursor is only meaningful for the filter set it came from.
  useEffect(() => {
    setCursors([]);
  }, [filterKey]);

  const cursor = cursors.length > 0 ? cursors[cursors.length - 1] : undefined;
  const { state, reload } = useResource<AdminList<Row>>(endpoint, {
    ...filters,
    cursor,
    // Part of the query key, so an action that changes a row can force a refetch without
    // this component needing an imperative handle.
    ...(refreshToken > 0 ? { _r: refreshToken } : {}),
  });

  const next = useCallback(
    (nextCursor: number) => setCursors((stack) => [...stack, nextCursor]),
    [],
  );
  const back = useCallback(() => setCursors((stack) => stack.slice(0, -1)), []);

  return (
    <Card
      title={title}
      description={description}
      actions={
        <Button
          variant="ghost"
          size="sm"
          onClick={reload}
          leadingIcon={<RotateCw size={14} />}
          // An operations console is read during an incident, so refreshing is a
          // first-class action rather than something to do with the browser.
        >
          Refresh
        </Button>
      }
      pad="flush"
    >
      {controls ? <div className="ad-controls">{controls}</div> : null}

      <ResourceView state={state} reload={reload}>
        {(data) => (
          <>
            {data.items.length === 0 ? (
              <div className="ad-pad">
                <NoRows title={emptyTitle} description={emptyDescription} />
              </div>
            ) : (
              <Table
                caption={caption}
                columns={columns}
                rows={data.items}
                rowKey={rowKey}
                density="compact"
                rowMuted={rowMuted}
              />
            )}

            {showNote && data.note ? <p className="ad-pad ad-muted">{data.note}</p> : null}

            {(cursors.length > 0 || data.hasMore) && data.items.length > 0 ? (
              <div className="ad-pager">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={cursors.length === 0}
                  onClick={back}
                  leadingIcon={<ChevronLeft size={14} />}
                >
                  Back
                </Button>
                <span className="ad-muted">
                  {/*
                    Deliberately not "page 3 of 12". A keyset scheme cannot know the total
                    without a second count query over the whole table, and inventing a
                    number here would be a lie an operator could act on.
                  */}
                  Showing {data.items.length} {data.items.length === 1 ? "row" : "rows"}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!data.hasMore || data.nextCursor === null}
                  onClick={() => data.nextCursor !== null && next(data.nextCursor)}
                  trailingIcon={<ChevronRight size={14} />}
                >
                  Next
                </Button>
              </div>
            ) : null}
          </>
        )}
      </ResourceView>
    </Card>
  );
}

/** A labelled `<select>` for a filter. Small enough that a design-system field is overkill. */
export function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly options: readonly { readonly value: string; readonly label: string }[];
}) {
  return (
    <label className="ad-filter">
      <span>{label}</span>
      <select value={value} onChange={(event) => onChange(event.target.value)}>
        {/*
          "Any" carries the empty string, which the API client drops from the query rather
          than sending blank — the API's strict schema would reject `?status=`.
        */}
        <option value="">Any</option>
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </label>
  );
}

/** A debounced search box, so a fast typist does not issue a request per keystroke. */
export function FilterSearch({
  label,
  value,
  onChange,
  placeholder,
}: {
  readonly label: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly placeholder?: string;
}) {
  const [draft, setDraft] = useState(value);

  useEffect(() => {
    setDraft(value);
  }, [value]);

  useEffect(() => {
    if (draft === value) return;
    const timer = setTimeout(() => onChange(draft), 300);
    return () => clearTimeout(timer);
  }, [draft, value, onChange]);

  return (
    <label className="ad-filter ad-filter--wide">
      <span>{label}</span>
      <input
        type="search"
        value={draft}
        placeholder={placeholder}
        onChange={(event) => setDraft(event.target.value)}
      />
    </label>
  );
}
