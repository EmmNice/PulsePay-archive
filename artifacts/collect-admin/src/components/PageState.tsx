/**
 * Rendering the four ways a screen can fail to show data.
 *
 * Every one of these is a DIFFERENT thing to tell an operator, and the temptation to
 * collapse them into one "error" component is exactly what makes an operations console
 * untrustworthy:
 *
 *   · loading   — skeletons, shaped like the content, so the layout does not jump.
 *   · forbidden — "your role cannot see this". Not a bug. Says which permission is missing
 *                 so the operator asks for the right thing.
 *   · blocked   — an external dependency is unresolved, named by its blocker id. The
 *                 platform is incomplete, not broken.
 *   · failed    — an actual failure, with a retry when retrying could help.
 *
 * A screen that showed "something went wrong" for a 403 would send an operator to file a
 * bug report about a working system.
 */
import type { ReactNode } from "react";
import { EmptyState, ErrorState, Notice, SkeletonTable } from "@workspace/collect-ui";
import { Lock, ShieldAlert } from "lucide-react";
import type { ResourceState } from "../lib/useResource.js";

export interface ResourceViewProps<T> {
  readonly state: ResourceState<T>;
  readonly reload: () => void;
  /** Rows for the loading skeleton, so it matches the table it is standing in for. */
  readonly skeletonRows?: number;
  readonly children: (data: T) => ReactNode;
}

export function ResourceView<T>({
  state,
  reload,
  skeletonRows = 8,
  children,
}: ResourceViewProps<T>) {
  if (state.status === "loading") {
    return <SkeletonTable rows={skeletonRows} />;
  }

  if (state.status === "forbidden") {
    return (
      <EmptyState
        icon={<Lock size={20} />}
        title="Your role does not have access to this"
        // The API's message names the permission, which is what an operator needs in
        // order to ask for the right one rather than "admin access".
        description={state.message}
      />
    );
  }

  if (state.status === "blocked") {
    return (
      <Notice tone="warning">
        <strong>Blocked: {state.blocker}</strong>
        <p>{state.message}</p>
        <p className="ad-muted">
          An unresolved external dependency, not a fault in the console. See
          docs/payment-collection/EXTERNAL-DEPENDENCIES.md for {state.blocker}.
        </p>
      </Notice>
    );
  }

  if (state.status === "failed") {
    return (
      <ErrorState
        message={state.message}
        // A retry is only offered when retrying could plausibly work. Offering it for a
        // 400 teaches an operator that the button does nothing.
        onRetry={state.retryable ? reload : undefined}
      />
    );
  }

  return <>{children(state.data)}</>;
}

/**
 * A dependency the platform cannot satisfy yet, shown INSIDE a screen that otherwise
 * worked.
 *
 * Distinct from the `blocked` state above: that one replaces the page, this one annotates
 * part of it. The reconciliation panel on a working dashboard is the case — the dashboard
 * loaded fine, and one figure on it is genuinely unavailable.
 */
export function BlockedNote({
  blocker,
  children,
}: {
  readonly blocker: string;
  readonly children: ReactNode;
}) {
  return (
    <Notice tone="warning">
      <strong>Blocked: {blocker}</strong>
      {children}
    </Notice>
  );
}

/** The banner shown when a privileged action is refused. */
export function ActionError({
  message,
  blocker,
}: {
  readonly message: string;
  readonly blocker: string | null;
}) {
  // `Notice` has no danger tone; warning is its strongest. The heading carries the
  // severity, which is what a reader takes from it anyway.
  return (
    <Notice tone="warning">
      <strong>{blocker ? `Blocked: ${blocker}` : "Refused"}</strong>
      <p>{message}</p>
      {blocker ? (
        <p className="ad-muted">
          The platform is missing an external confirmation. Nothing was changed.
        </p>
      ) : null}
    </Notice>
  );
}

/**
 * An empty result, distinguished from "nothing to show because it is broken".
 *
 * On a queue screen an empty list is good news and should read as such — "no open
 * discrepancies" is a result, and rendering it identically to an error would make an
 * operator doubt a healthy platform.
 */
export function NoRows({
  title,
  description,
}: {
  readonly title: string;
  readonly description?: string;
}) {
  return <EmptyState icon={<ShieldAlert size={20} />} title={title} description={description} />;
}
