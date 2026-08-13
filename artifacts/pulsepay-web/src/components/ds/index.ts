/**
 * PulsePay design-system components.
 *
 * These own product-wide semantics that must not be re-implemented per screen:
 *   Money        - how an amount is formatted and coloured
 *   StatusBadge  - how a backend status is worded and coloured
 *
 * Generic UI primitives (Button, Card, Input, ...) live in `@/components/ui`.
 */
export { Money } from "./Money";
export type { MoneyProps, MoneyDirection, MoneySize } from "./Money";

export {
  StatusBadge,
  resolveStatus,
  statusTone,
  statusLabel,
  statusHelp,
} from "./StatusBadge";
export type { StatusBadgeProps, StatusTone } from "./StatusBadge";

export { SectionHeader, DataRow, EmptyState, ErrorState } from "./patterns";
export type {
  SectionHeaderProps,
  DataRowProps,
  EmptyStateProps,
  ErrorStateProps,
} from "./patterns";
