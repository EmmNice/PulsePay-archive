# PayPulse - Digital Wallet Application

## Overview

PayPulse is a fintech-inspired digital wallet application that enables users to manage money, send/receive payments, view transaction history, and manage recurring subscriptions. The application features a modern React frontend with a polished UI and an Express backend with PostgreSQL database storage.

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
- **Provider**: Replit OpenID Connect (OIDC) + local email/password (dual auth)
- **Session Management**: Express sessions stored in PostgreSQL
- **Implementation**: Located in `server/replit_integrations/auth/`
- **User Storage**: Users table with profile information synced from Replit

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
- **Replit OIDC**: OpenID Connect provider for user authentication
- **Required Environment Variables**:
  - `REPL_ID` - Replit environment identifier
  - `ISSUER_URL` - OIDC issuer (defaults to Replit)
  - `SESSION_SECRET` - Session encryption key
  - `PRIMARY_DATABASE_URL` - Neon PostgreSQL connection string (shared dev+prod)
  - `DATABASE_URL` - Replit internal PostgreSQL (dev fallback only)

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

## Live Chat System

Real-time WebSocket chat between users and admins.

- **WebSocket server**: `server/chat.ts` — attached to the HTTP server at `/ws/chat`
- **DB tables**: `chat_rooms` (one per user), `chat_messages` (all messages with `isAdmin`, `isRead`)
- **REST**: `POST /api/chat/room` (get/create room), `GET /api/admin/chat/rooms`, `GET /api/admin/chat/rooms/:id/messages`
- **User side**: Floating `ChatWidget` in `Layout.tsx` (hidden for admin accounts) — opens a polished chat panel, shows typing indicator, unread badge
- **Admin side**: "Live Chat" tab in `Admin.tsx` — left panel lists all conversations with unread count badges; right panel is the full chat window with real-time send/receive
- **Hook**: `client/src/hooks/use-chat.ts` — manages WS lifecycle, reconnects, message dispatch

## Pending Features

### Welcome Email on Signup (not yet implemented)
- The signup flow (`server/localAuth.ts`) creates the user account and wallet but does not send a welcome email.
- To add this: connect **Resend** (resend.com, free tier) or **SendGrid** via the Replit integrations panel.
- The send logic should go in `server/localAuth.ts` right after `await storage.createWallet(user.id)`.
- Email should greet the user by first name and confirm their PayPulse account is ready.
