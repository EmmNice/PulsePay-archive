/**
 * Small shared UI pieces.
 *
 * Kept intentionally minimal — the dashboard's job is to render real API data honestly, so
 * these focus on the three states every data view must handle (loading, error, empty) and
 * on displaying money through the one formatter. There is no chart library and no
 * fabricated statistic anywhere.
 */
import type { ReactNode } from "react";
import { ApiError } from "./lib/api.js";
import { formatMinor } from "./lib/money.js";
import type { QueryState } from "./lib/useApi.js";

export function Money({ minor, currency }: { minor: number; currency: string }): ReactNode {
  return <span className="money">{formatMinor(minor, currency)}</span>;
}

export function Card({ title, children }: { title?: string; children: ReactNode }): ReactNode {
  return (
    <section className="card">
      {title ? <h2 className="card-title">{title}</h2> : null}
      {children}
    </section>
  );
}

export function EmptyState({ message }: { message: string }): ReactNode {
  // An honest empty state. A merchant with no data sees this, never a zero-filled table
  // or a placeholder chart — an invented number is worse than an empty one.
  return <p className="empty">{message}</p>;
}

export function ErrorNote({ error }: { error: ApiError }): ReactNode {
  return (
    <p className="error" role="alert">
      {error.message}
    </p>
  );
}

/**
 * Render the three states of a query, so no page reads data that is not there.
 *
 * A component passes what to render when ready; loading and error are handled uniformly,
 * and there is no code path on which a page reads `.data` before it exists.
 */
export function Loaded<T>({
  state,
  empty,
  children,
}: {
  state: QueryState<T>;
  empty?: (data: T) => boolean;
  children: (data: T) => ReactNode;
}): ReactNode {
  if (state.status === "loading") return <p className="loading">Loading…</p>;
  if (state.status === "error") return <ErrorNote error={state.error} />;
  if (empty?.(state.data)) return <EmptyState message="Nothing here yet." />;
  return <>{children(state.data)}</>;
}
