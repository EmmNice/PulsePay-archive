/**
 * The dashboard's thin adapter over the design system.
 *
 * Everything visual now comes from `@workspace/collect-ui`. What lives here is the one piece
 * that is specific to this app: turning a `QueryState` into the right one of the three states
 * every data view must handle, so a page CANNOT read data that is not there.
 *
 * `Loaded` takes a `skeleton` so a table can show a shaped placeholder rather than a spinner —
 * the layout does not jump when the data lands — and an `empty` predicate so an honest empty
 * state is the default rather than something each page remembers.
 */
import type { ReactNode } from "react";
import { EmptyState, ErrorState, SkeletonBlock, SkeletonTable } from "@workspace/collect-ui";
import type { QueryState } from "./lib/useApi.js";

export { Money, Card, StatCard, StatusBadge, Badge, Table, CellCode, CellMeta } from "@workspace/collect-ui";

export interface LoadedProps<T> {
  readonly state: QueryState<T> & { readonly reload: () => void };
  /** True when the response is well-formed but carries nothing. */
  readonly empty?: (data: T) => boolean;
  /** What the empty state says. Written per page, because "nothing here" is not useful. */
  readonly emptyTitle?: string;
  readonly emptyDescription?: ReactNode;
  readonly emptyAction?: ReactNode;
  /** The loading shape. `table` matches a table's rows so nothing shifts on arrival. */
  readonly skeleton?: "table" | "block" | "none";
  readonly skeletonRows?: number;
  readonly skeletonColumns?: number;
  readonly children: (data: T) => ReactNode;
}

export function Loaded<T>({
  state,
  empty,
  emptyTitle = "Nothing here yet",
  emptyDescription,
  emptyAction,
  skeleton = "block",
  skeletonRows = 5,
  skeletonColumns = 4,
  children,
}: LoadedProps<T>): ReactNode {
  if (state.status === "loading") {
    if (skeleton === "none") return null;
    return skeleton === "table" ? (
      <SkeletonTable rows={skeletonRows} columns={skeletonColumns} />
    ) : (
      <SkeletonBlock lines={3} />
    );
  }

  if (state.status === "error") {
    return (
      <ErrorState
        message={state.error.message}
        // The client reports a transport failure as code `network_error`, which is a
        // different problem from "the API said no" and deserves a different explanation.
        kind={state.error.code === "network_error" ? "network" : "request"}
        onRetry={state.reload}
      />
    );
  }

  if (empty?.(state.data)) {
    return (
      <EmptyState title={emptyTitle} description={emptyDescription} action={emptyAction} />
    );
  }

  return <>{children(state.data)}</>;
}
