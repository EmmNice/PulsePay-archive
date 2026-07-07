# PulsePay - Digital Wallet Application

## Overview

PulsePay is a fintech-inspired digital wallet application that enables users to manage money, send/receive payments, view transaction history, and manage recurring subscriptions. The application features a modern React frontend with a polished UI and an Express backend with PostgreSQL database storage.

## User Preferences

Preferred communication style: Simple, everyday language.

## System Architecture

### Frontend Architecture
- **Framework**: React 18 with TypeScript
- **Routing**: Wouter (lightweight React router)
- **State Management**: TanStack React Query for server state and caching
- **UI Components**: shadcn/ui component library built on Radix UI primitives
- **Styling**: Tailwind CSS with custom fintech-themed design tokens
- **Animations**: Framer Motion for smooth transitions
- **Forms**: React Hook Form with Zod validation

### Backend Architecture
- **Runtime**: Node.js with Express
- **Language**: TypeScript with ESM modules
- **API Pattern**: RESTful endpoints defined in shared routes file
- **Build Tool**: Vite for frontend, esbuild for server bundling

### Deployment Architecture — TWO independent platforms, no interference
The same GitHub repo deploys to two platforms on every push to `main`. They are **fully isolated** — a change targeting one platform must never break the other. Keep platform-specific settings in platform-specific files.

| | **Railway** (full app) | **Vercel** (admin portal only) |
|---|---|---|
| Serves | Frontend + API + admin backend at `pulsepay.com.ng` | React admin UI only; calls Railway API |
| Config files (edit these ONLY for that platform) | `Dockerfile`, `railway.json`, `railway.toml` | `vercel.json` |
| Build command | `node script/build.mjs` (client **and** server, programmatic Vite + esbuild) | `npm run build:client` → `node script/build-client.mjs` (client only, programmatic Vite) |
| Install | `npm ci --include=dev` (in Dockerfile; sets `NPM_CONFIG_PRODUCTION=false` itself) | `npm ci --no-audit --no-fund --maxsockets=3` (in vercel.json) |
| Node version | `node:20-slim` (Dockerfile) | pinned via `engines.node: "20.x"` + dashboard Node 20 |

**Isolation rules (why the two never interfere):**
- **Separate build scripts**: Railway uses `script/build.mjs`, Vercel uses `script/build-client.mjs`. Editing one build cannot affect the other.
- **Build via programmatic Vite API, never the `vite` CLI.** Both scripts do `import { build } from "vite"`. The `vite` CLI depends on the `node_modules/.bin/vite` symlink, which is not reliably resolvable on Vercel's builder (caused repeated `exited with 127`). Never change these back to `"vite build"`.
- **Vercel needs no devDependencies**: `vite` and `@vitejs/plugin-react` live in `dependencies`, so the Vercel client build works even with `--omit=dev`. It does not depend on `.npmrc production=false` (that setting is legacy; Railway sets its own via Dockerfile). A Railway-motivated `.npmrc` change cannot starve Vercel of build tools.
- **Shared files** (`package.json`, `package-lock.json`, `vite.config.ts`) describe the shared frontend and intentionally affect both — that is correct, they are the same app. Keep them platform-agnostic (no Railway-only or Vercel-only hacks).
- Pin `engines.node` to a concrete major (`"20.x"`), never a range like `">=20"` — a range lets Vercel pick a newer Node/npm than tested, which crashes its install (`Exit handler never called!`).

### Data Storage
- **Database**: PostgreSQL with Drizzle ORM
- **Primary DB**: Neon (neon.tech) — single external database shared by BOTH dev preview and production deployment
- **Connection priority**: `PRIMARY_DATABASE_URL` secret (Neon) → falls back to `DATABASE_URL` (Replit internal, dev only)
- **Why Neon**: Replit's built-in Helium DB is environment-scoped — dev and prod each get a separate instance automatically. Using Neon as a single external DB ensures all users and data are unified across both environments.
- **Schema Location**: `shared/schema.ts` defines all database tables
- **Migrations**: Drizzle Kit for schema migrations (`npm run db:push`) — targets `PRIMARY_DATABASE_URL` if set
- **Session Storage**: PostgreSQL-backed sessions via connect-pg-simple

### Demo Data Cleanup
- On every server startup, `server/index.ts` runs `removeDemoData()` which deletes fake seed users (`user_1`, `user_2`, `user_3`) and all their associated transactions, wallets, subscriptions, chat rooms, and messages.
- This ensures the production database is also cleaned up automatically after redeployment.

### Authentication
- **Provider**: OpenID Connect (OIDC) + local email/password (dual auth)
- **Session Management**: Express sessions stored in PostgreSQL
- **Implementation**: `server/integrations/auth/` (re-exports from `server/replit_integrations/auth/`)
- **Admin Login**: Dedicated page at `/admin-login` — email + password + 6-digit OTP (2FA)
- **User Storage**: Users table with profile information

### Key Design Patterns
- **Shared Types**: TypeScript schemas shared between frontend and backend via `@shared/` path alias
- **API Route Definitions**: Centralized in `shared/routes.ts` with Zod schemas for type-safe requests/responses
- **Protected Routes**: Frontend route guards redirect unauthenticated users to login
- **Database Storage Interface**: `IStorage` interface in `server/storage.ts` abstracts database operations

### Project Structure
```
├── client/           # React frontend
│   └── src/
│       ├── components/   # UI components (shadcn/ui)
│       ├── pages/        # Route pages
│       ├── hooks/        # Custom React hooks
│       └── lib/          # Utilities
├── server/           # Express backend
│   ├── routes.ts     # API route handlers
│   ├── storage.ts    # Database operations
│   └── replit_integrations/  # Auth module
├── shared/           # Shared types and schemas
│   ├── schema.ts     # Drizzle database schema
│   ├── routes.ts     # API route definitions
│   └── models/       # Data models
└── migrations/       # Database migrations
```

## External Dependencies

### Database
- **PostgreSQL (Neon)**: Primary data store shared across dev + prod
- **Connection**: Via `PRIMARY_DATABASE_URL` secret (neon.tech connection string)
- **Fallback**: `DATABASE_URL` (Replit Helium, available in dev workspace only)

### Authentication
- **Auth providers**: OpenID Connect (OIDC, optional) + local email/password
- **Required Environment Variables**:
  - `SESSION_SECRET` - Session encryption key
  - `PRIMARY_DATABASE_URL` - Neon PostgreSQL connection string (shared dev+prod)
  - `DATABASE_URL` - PostgreSQL (dev fallback only)
  - `APP_URL` - **Required on Railway** — public base URL e.g. `https://pulsepay.com.ng`. Used to build password-reset email links. Without this, reset links will point to localhost and be broken.
  - `CORS_ORIGINS` - **Required on Railway when Vercel is live** — comma-separated allowed frontend origins e.g. `https://pulse-pay-black.vercel.app`. Enables cross-origin cookies.
  - `REPL_ID` - Replit workspace only — enables OIDC via Replit (not needed on Railway)

### Third-Party Libraries
- **Drizzle ORM**: Type-safe database queries and schema management
- **Passport.js**: Authentication middleware with OpenID Connect strategy
- **Zod**: Runtime schema validation for API requests/responses
- **date-fns**: Date formatting for transactions
- **Framer Motion**: Animation library for UI transitions

### Development Tools
- **Vite**: Frontend build and development server with HMR
- **TSX**: TypeScript execution for development
- **Drizzle Kit**: Database migration tooling

## Support System

Fintech-style support hub for all users.

### Public (unauthenticated) users — `/support`
- Full form: Full Name, Email, Phone (optional), Subject, Message
- Stored in `support_messages` table; admin can mark Open/Resolved
- Endpoint: `POST /api/support`
- Quick links: Email + WhatsApp

### Logged-in users — `/support`
- **Hub view**: 4 option cards (Live Chat, Email Support, WhatsApp, Previous Tickets)
- **Live Chat**: opens active ticket (open/pending/reopened) or creates a new one
- **Ticket history**: list of all tickets with status badges, click to view any
- **Per-ticket view**: live chat for active tickets; read-only + action buttons for resolved
- **Resolved ticket actions**: Reopen Ticket | Start New Chat | Email Support | WhatsApp
- **Reopen**: sets status → "reopened", inserts system message in thread, admin notified
- Ticket lifecycle: `open → pending → resolved → reopened → pending → resolved`
- Endpoints: `GET/POST /api/chat/rooms`, `GET /api/chat/rooms/:id/messages`, `POST /api/chat/rooms/:id/reopen`

### Admin Support tab — `/admin` → Support
- **Sub-tab "Public Messages"**: form submissions, filterable by Open/Resolved
- **Sub-tab "Live Chat Tickets"**: all tickets filterable by Open/Pending/Reopened/Resolved
  - Status buttons per ticket: Open | Pending | Reopened | Resolved
  - Reopened badge shown in orange (urgent signal)
  - User "Profile →" link navigates to user detail
- `PATCH /api/admin/chat/rooms/:id/status` — admin sets Open/Pending/Resolved/Reopened

### Admin Chat tab — `/admin` → Live Chat
- Left panel: **only active rooms** (open/pending/reopened), resolved filtered out
- Reopened tickets highlighted with orange badge
- Chat header: "View profile →" link to user detail
- Right panel: full chat window with status buttons in header
- Real-time via WebSocket + REST polling fallback

## Pending Features

### Welcome Email on Signup (not yet implemented)
- The signup flow (`server/localAuth.ts`) creates the user account and wallet but does not send a welcome email.
- To add this: connect **Resend** (resend.com, free tier) or **SendGrid** via the Replit integrations panel.
- The send logic should go in `server/localAuth.ts` right after `await storage.createWallet(user.id)`.
- Email should greet the user by first name and confirm their PulsePay account is ready.
