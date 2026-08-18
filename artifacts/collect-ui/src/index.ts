/**
 * PulsePay Collect design system — public surface.
 *
 * Consumed as SOURCE by each of the three deployables. There is no build step and no shared
 * runtime bundle: `collect-merchant`, `collect-checkout` and `collect-admin` each compile
 * this into their own artifact, so they share a design language while remaining physically
 * separate applications on separate domains.
 *
 * Stylesheets are imported separately by each app's entry point, in cascade order:
 *
 *   import "@workspace/collect-ui/tokens.css";
 *   import "@workspace/collect-ui/base.css";
 *   import "@workspace/collect-ui/components.css";
 */

// -- logic (pure, tested) ----------------------------------------------------------------
export { cx, variantClass } from "./lib/cx.js";
export {
  type AmountParts,
  type FormatMinorOptions,
  amountParts,
  exponentOf,
  formatMinor,
  symbolOf,
} from "./lib/money.js";
export { type Tone, isIndeterminate, labelForStatus, toneForStatus } from "./lib/status.js";
export { isActive } from "./lib/nav.js";
export {
  type ResolvedTheme,
  type ThemePreference,
  THEME_STORAGE_KEY,
  isThemePreference,
  nextTheme,
  resolveTheme,
  themeAttribute,
  themeLabel,
} from "./lib/theme.js";

// -- primitives --------------------------------------------------------------------------
export { Button, type ButtonProps, type ButtonSize, type ButtonVariant } from "./components/Button.js";
export { Spinner, type SpinnerProps } from "./components/Spinner.js";
export { Money, type MoneyProps } from "./components/Money.js";
export {
  Badge,
  type BadgeProps,
  EnvironmentBadge,
  StatusBadge,
  type StatusBadgeProps,
} from "./components/Badge.js";
export { Card, type CardProps, StatCard } from "./components/Card.js";
export {
  Skeleton,
  SkeletonBlock,
  type SkeletonProps,
  SkeletonTable,
} from "./components/Skeleton.js";
export {
  EmptyState,
  type EmptyStateProps,
  ErrorState,
  type ErrorStateProps,
  Notice,
} from "./components/States.js";
export {
  CellCode,
  CellMeta,
  type Column,
  Table,
  type TableProps,
} from "./components/Table.js";
export {
  Field,
  FormActions,
  SelectField,
  type SelectFieldProps,
  TextField,
  type TextFieldProps,
} from "./components/Field.js";
export {
  ConfirmDialog,
  type ConfirmDialogProps,
  Dialog,
  type DialogProps,
} from "./components/Dialog.js";
export { type Toast, ToastProvider, type ToastTone, useToast } from "./components/Toast.js";
export { ThemeToggle, useTheme } from "./components/ThemeToggle.js";
export {
  AppShell,
  type AppShellProps,
  type NavItem,
  type NavSection,
} from "./components/AppShell.js";
