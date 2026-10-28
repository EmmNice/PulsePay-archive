import type { Config } from "tailwindcss";

/**
 * PulsePay Tailwind theme.
 *
 * Design-system constraints enforced here rather than by convention:
 *
 *  RADIUS — exactly four values exist (6 / 10 / 14 / 18px) plus `full`.
 *    The audit found 15 distinct radii in use. Rather than editing ~1,100
 *    call sites, the scale itself is collapsed: xl aliases lg, and 3xl
 *    aliases 2xl. Existing markup keeps working and instantly becomes
 *    consistent.
 *
 *  ELEVATION — exactly three values exist (e1 / e2 / e3). The audit found
 *    10 shadows including four hand-rolled coloured glows. All default
 *    Tailwind shadow steps are remapped onto the three real elevations.
 *
 *  COLOUR — every colour resolves to a CSS variable declared in index.css,
 *    so light/dark and any future theme are handled in one place.
 */
/**
 * The admin console's source, which the CUSTOMER build has no use for.
 *
 * `Admin.tsx` alone is 328 KB of source and `components/admin/` another 60 KB. Tailwind
 * scanned all of it for every build, so every utility class that exists only in the
 * back-office — its tables, its dense forms, its `admin-*` colour tokens — was emitted
 * into the stylesheet a customer downloads. That stylesheet is render-blocking and was
 * 168 KB.
 *
 * Verified admin-only before excluding: `CustomerApp.tsx` references none of these (its
 * single "Admin" match is a comment explaining that the console is a separate entry
 * point), and `components/admin/` is imported by `Admin.tsx` and nothing else.
 *
 * Tailwind's scan is purely static, so a class cannot be "used at runtime" from a file
 * that was not scanned — if a shared component needs a class, that class appears in the
 * shared component's own source and is still found.
 */
const ADMIN_ONLY_SOURCES = [
  "./src/pages/Admin.tsx",
  "./src/pages/AdminLogin.tsx",
  "./src/pages/AcceptAdminInvite.tsx",
  "./src/components/admin/**/*.{js,jsx,ts,tsx}",
];

/**
 * Which sources this build scans.
 *
 * Read from `APP_TARGET`, the same variable `vite.config.ts` requires for a production
 * build, so the stylesheet is scoped by the same switch that scopes the JavaScript. When
 * it is unset — `tailwind` invoked directly, an editor's language server, a test — the
 * default is to scan EVERYTHING. Fewer classes is the risk-bearing direction, so the
 * fallback is the conservative one: a missing variable produces a larger stylesheet, never
 * a broken one.
 */
function contentForTarget(): string[] {
  const all = ["./index.html", "./src/**/*.{js,jsx,ts,tsx}"];
  return process.env.APP_TARGET === "customer"
    ? [...all, ...ADMIN_ONLY_SOURCES.map((p) => `!${p}`)]
    : all;
}

export default {
  darkMode: ["class"],
  content: contentForTarget(),
  theme: {
    extend: {
      borderRadius: {
        sm: "0.375rem",   /*  6px */
        DEFAULT: "0.625rem", /* 10px */
        md: "0.625rem",   /* 10px */
        lg: "0.875rem",   /* 14px */
        xl: "0.875rem",   /* 14px - aliased to lg */
        "2xl": "1.125rem", /* 18px */
        "3xl": "1.125rem", /* 18px - aliased to 2xl */
      },
      boxShadow: {
        e1: "var(--shadow-e1)",
        e2: "var(--shadow-e2)",
        e3: "var(--shadow-e3)",
        /* Legacy Tailwind steps remapped onto the three real elevations. */
        xs: "var(--shadow-e1)",
        sm: "var(--shadow-e1)",
        DEFAULT: "var(--shadow-e1)",
        md: "var(--shadow-e1)",
        lg: "var(--shadow-e2)",
        xl: "var(--shadow-e3)",
        "2xl": "var(--shadow-e3)",
        none: "none",
      },
      colors: {
        background: "hsl(var(--background) / <alpha-value>)",
        foreground: "hsl(var(--foreground) / <alpha-value>)",
        border: "hsl(var(--border) / <alpha-value>)",
        "border-strong": "hsl(var(--border-strong) / <alpha-value>)",
        input: "hsl(var(--input) / <alpha-value>)",
        ring: "hsl(var(--ring) / <alpha-value>)",

        card: {
          DEFAULT: "hsl(var(--card) / <alpha-value>)",
          foreground: "hsl(var(--card-foreground) / <alpha-value>)",
          border: "hsl(var(--card-border) / <alpha-value>)",
        },
        raised: {
          DEFAULT: "hsl(var(--raised) / <alpha-value>)",
          foreground: "hsl(var(--raised-foreground) / <alpha-value>)",
        },
        popover: {
          DEFAULT: "hsl(var(--popover) / <alpha-value>)",
          foreground: "hsl(var(--popover-foreground) / <alpha-value>)",
          border: "hsl(var(--popover-border) / <alpha-value>)",
        },

        primary: {
          DEFAULT: "hsl(var(--primary) / <alpha-value>)",
          foreground: "hsl(var(--primary-foreground) / <alpha-value>)",
          /*
           * The fill behind white text on a filled control.
           *
           * Deliberately distinct from `DEFAULT`: the brand colour itself is
           * 3.56:1 against white and fails AA for normal text, so it may be the
           * identity but not the background for a label. See the long note in
           * index.css. Anything that draws a coral surface UNDER TEXT uses this;
           * anything that draws the brand uses `DEFAULT`.
           */
          fill: "hsl(var(--primary-fill) / <alpha-value>)",
          hover: "hsl(var(--primary-hover) / <alpha-value>)",
          active: "hsl(var(--primary-active) / <alpha-value>)",
          surface: "hsl(var(--primary-surface) / <alpha-value>)",
          border: "var(--primary-border)",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary) / <alpha-value>)",
          foreground: "hsl(var(--secondary-foreground) / <alpha-value>)",
          border: "var(--secondary-border)",
        },
        muted: {
          DEFAULT: "hsl(var(--muted) / <alpha-value>)",
          foreground: "hsl(var(--muted-foreground) / <alpha-value>)",
          border: "var(--muted-border)",
        },
        accent: {
          DEFAULT: "hsl(var(--accent) / <alpha-value>)",
          foreground: "hsl(var(--accent-foreground) / <alpha-value>)",
          border: "var(--accent-border)",
        },

        /* --- Financial semantics --- */
        "money-in": {
          DEFAULT: "hsl(var(--money-in) / <alpha-value>)",
          surface: "hsl(var(--money-in-surface) / <alpha-value>)",
        },
        "money-out": {
          DEFAULT: "hsl(var(--money-out) / <alpha-value>)",
          surface: "hsl(var(--money-out-surface) / <alpha-value>)",
        },

        /* --- Status semantics --- */
        success: {
          DEFAULT: "hsl(var(--success) / <alpha-value>)",
          foreground: "hsl(var(--success-foreground) / <alpha-value>)",
          surface: "hsl(var(--success-surface) / <alpha-value>)",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive) / <alpha-value>)",
          foreground: "hsl(var(--destructive-foreground) / <alpha-value>)",
          surface: "hsl(var(--destructive-surface) / <alpha-value>)",
          border: "var(--destructive-border)",
        },
        warning: {
          DEFAULT: "hsl(var(--warning) / <alpha-value>)",
          foreground: "hsl(var(--warning-foreground) / <alpha-value>)",
          surface: "hsl(var(--warning-surface) / <alpha-value>)",
        },
        info: {
          DEFAULT: "hsl(var(--info) / <alpha-value>)",
          foreground: "hsl(var(--info-foreground) / <alpha-value>)",
          surface: "hsl(var(--info-surface) / <alpha-value>)",
        },
        pending: {
          DEFAULT: "hsl(var(--pending) / <alpha-value>)",
          foreground: "hsl(var(--pending-foreground) / <alpha-value>)",
          surface: "hsl(var(--pending-surface) / <alpha-value>)",
        },
        processing: {
          DEFAULT: "hsl(var(--processing) / <alpha-value>)",
          foreground: "hsl(var(--processing-foreground) / <alpha-value>)",
          surface: "hsl(var(--processing-surface) / <alpha-value>)",
        },
        refunded: {
          DEFAULT: "hsl(var(--refunded) / <alpha-value>)",
          foreground: "hsl(var(--refunded-foreground) / <alpha-value>)",
          surface: "hsl(var(--refunded-surface) / <alpha-value>)",
        },
        reversed: {
          DEFAULT: "hsl(var(--reversed) / <alpha-value>)",
          foreground: "hsl(var(--reversed-foreground) / <alpha-value>)",
          surface: "hsl(var(--reversed-surface) / <alpha-value>)",
        },
        disabled: {
          DEFAULT: "hsl(var(--disabled) / <alpha-value>)",
          foreground: "hsl(var(--disabled-foreground) / <alpha-value>)",
          surface: "hsl(var(--disabled-surface) / <alpha-value>)",
        },

        chart: {
          "1": "hsl(var(--chart-1) / <alpha-value>)",
          "2": "hsl(var(--chart-2) / <alpha-value>)",
          "3": "hsl(var(--chart-3) / <alpha-value>)",
          "4": "hsl(var(--chart-4) / <alpha-value>)",
          "5": "hsl(var(--chart-5) / <alpha-value>)",
        },
        sidebar: {
          DEFAULT: "hsl(var(--sidebar) / <alpha-value>)",
          foreground: "hsl(var(--sidebar-foreground) / <alpha-value>)",
          border: "hsl(var(--sidebar-border) / <alpha-value>)",
          ring: "hsl(var(--sidebar-ring) / <alpha-value>)",
        },
        "sidebar-primary": {
          DEFAULT: "hsl(var(--sidebar-primary) / <alpha-value>)",
          foreground: "hsl(var(--sidebar-primary-foreground) / <alpha-value>)",
          border: "var(--sidebar-primary-border)",
        },
        "sidebar-accent": {
          DEFAULT: "hsl(var(--sidebar-accent) / <alpha-value>)",
          foreground: "hsl(var(--sidebar-accent-foreground) / <alpha-value>)",
          border: "var(--sidebar-accent-border)",
        },
        admin: {
          header: "hsl(var(--admin-header) / <alpha-value>)",
          "header-foreground": "hsl(var(--admin-header-foreground) / <alpha-value>)",
          "header-border": "hsl(var(--admin-header-border) / <alpha-value>)",
          content: "hsl(var(--admin-content) / <alpha-value>)",
          "content-foreground": "hsl(var(--admin-content-foreground) / <alpha-value>)",
          muted: "hsl(var(--admin-muted) / <alpha-value>)",
          "muted-foreground": "hsl(var(--admin-muted-foreground) / <alpha-value>)",
          badge: "hsl(var(--admin-badge) / <alpha-value>)",
          "badge-foreground": "hsl(var(--admin-badge-foreground) / <alpha-value>)",
        },
        /* --- Marketing site (tokens in index.css, "Marketing site") --- */
        mk: {
          page: "hsl(var(--mk-page) / <alpha-value>)",
          subtle: "hsl(var(--mk-subtle) / <alpha-value>)",
          panel: "hsl(var(--mk-panel) / <alpha-value>)",
          line: "hsl(var(--mk-line) / <alpha-value>)",
          hero: "hsl(var(--mk-hero) / <alpha-value>)",
          "hero-ink": "hsl(var(--mk-hero-ink) / <alpha-value>)",
          ink: "hsl(var(--mk-ink) / <alpha-value>)",
          "on-ink": "hsl(var(--mk-on-ink) / <alpha-value>)",
          "on-ink-muted": "hsl(var(--mk-on-ink-muted) / <alpha-value>)",
        },
        status: {
          online: "hsl(var(--success) / <alpha-value>)",
          away: "hsl(var(--warning) / <alpha-value>)",
          busy: "hsl(var(--destructive) / <alpha-value>)",
          offline: "hsl(var(--disabled) / <alpha-value>)",
        },
      },
      fontFamily: {
        sans: ["var(--font-sans)"],
        serif: ["var(--font-serif)"],
        mono: ["var(--font-mono)"],
        display: ["var(--font-display)"],
        body: ["var(--font-body)"],
      },
      spacing: {
        /* Named 8-pt layout steps. */
        "page-x": "var(--space-page-x)",
        "page-y": "var(--space-page-y)",
        section: "var(--space-section)",
        card: "var(--space-card)",
        stack: "var(--space-stack)",
        tap: "2.75rem", /* 44px WCAG 2.5.5 minimum */
      },
      minHeight: {
        tap: "2.75rem",
      },
      minWidth: {
        tap: "2.75rem",
      },
      keyframes: {
        "accordion-down": {
          from: { height: "0" },
          to: { height: "var(--radix-accordion-content-height)" },
        },
        "accordion-up": {
          from: { height: "var(--radix-accordion-content-height)" },
          to: { height: "0" },
        },
        "fade-in": {
          from: { opacity: "0" },
          to: { opacity: "1" },
        },
        "fade-in-up": {
          from: { opacity: "0", transform: "translateY(6px)" },
          to: { opacity: "1", transform: "translateY(0)" },
        },
        shimmer: {
          "100%": { transform: "translateX(100%)" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "fade-in": "fade-in 0.2s ease-out",
        "fade-in-up": "fade-in-up 0.24s ease-out",
        shimmer: "shimmer 1.6s infinite",
      },
    },
  },
  plugins: [require("tailwindcss-animate"), require("@tailwindcss/typography")],
} satisfies Config;
