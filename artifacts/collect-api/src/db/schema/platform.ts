/**
 * Platform configuration tables.
 *
 * Not tenant-owned: no `business_id`, and the tenant database role has had its
 * privileges revoked on all of them. They are read with the service role and
 * the results are scoped by the application before reaching a merchant.
 */
import {
  bigint,
  bigserial,
  boolean,
  char,
  integer,
  jsonb,
  smallint,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";
import { businessTypeEnum, collect, environmentEnum, kybDocumentTypeEnum } from "./enums.js";

export const currencyConfig = collect.table("currency_config", {
  currency: char("currency", { length: 3 }).primaryKey(),
  exponent: smallint("exponent").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  minimumAmountMinor: bigint("minimum_amount_minor", { mode: "number" }),
  maximumAmountMinor: bigint("maximum_amount_minor", { mode: "number" }),
  notes: text("notes"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const paymentMethods = collect.table("payment_methods", {
  code: text("code").primaryKey(),
  displayName: text("display_name").notNull(),
  description: text("description"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * currency × provider × method → enabled.
 *
 * A capability that the provider has not confirmed is simply absent, which is
 * why this table is seeded empty. Absent means the method is never offered.
 */
export const providerCapabilities = collect.table(
  "provider_capabilities",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    provider: text("provider").notNull(),
    environment: environmentEnum("environment").notNull(),
    currency: char("currency", { length: 3 })
      .notNull()
      .references(() => currencyConfig.currency),
    paymentMethodCode: text("payment_method_code")
      .notNull()
      .references(() => paymentMethods.code),
    enabled: boolean("enabled").notNull().default(false),
    requiresProviderApproval: boolean("requires_provider_approval").notNull().default(false),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
    confirmedSource: text("confirmed_source"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [unique().on(t.provider, t.environment, t.currency, t.paymentMethodCode)],
);

export const platformConfig = collect.table("platform_config", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  description: text("description"),
  updatedBy: text("updated_by"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * The KYB requirement catalogue.
 *
 * Single source of truth for `can_request_live`, read by both the merchant
 * checklist and the platform-admin review screen so the two cannot disagree
 * about what is outstanding.
 */
export const kybRequirements = collect.table("kyb_requirements", {
  code: text("code").primaryKey(),
  documentType: kybDocumentTypeEnum("document_type"),
  displayName: text("display_name").notNull(),
  description: text("description").notNull(),
  appliesToBusinessType: businessTypeEnum("applies_to_business_type").array(),
  perDirector: boolean("per_director").notNull().default(false),
  maxAgeDays: integer("max_age_days"),
  required: boolean("required").notNull().default(true),
  sortOrder: integer("sort_order").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
