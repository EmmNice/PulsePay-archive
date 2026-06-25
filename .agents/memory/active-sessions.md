---
name: Active sessions tracking
description: How login sessions are tracked in active_sessions and how users can revoke them
---

## Schema (shared/schema.ts)
`active_sessions` table: id, userId (FK → users.id CASCADE), sessionToken (unique), deviceInfo, ipAddress, lastActive, createdAt

## Insert on login (server/localAuth.ts)
Done inside `req.session.save(async () => { ... })` callback after setting `req.session.userId`. Non-blocking, wrapped in try/catch. Stores User-Agent (trimmed to 255 chars) + IP from getClientIp().

## Delete on logout (server/localAuth.ts)
Captures `req.session?.id` before `session.destroy()`, then deletes matching active_sessions row. Best-effort.

## User-facing UI (client/src/pages/Settings.tsx)
`ActiveSessionsPanel` component — expandable section under "Active Sessions". 
- Queries `GET /api/sessions` (lazy — only when expanded)
- Shows device type parsed from User-Agent + IP + last active
- Current session labeled "Current" (index 0, most recently active)
- X button on other sessions → `DELETE /api/sessions/:id`
- "Sign out all other devices" → `DELETE /api/sessions`

## Server routes (server/routes.ts)
- `GET /api/sessions` — user's own sessions, ordered by lastActive desc
- `DELETE /api/sessions/:id` — ownership-checked; deletes active_sessions row + express sessions row
- `DELETE /api/sessions` — revokes all sessions except current (matched by `req.session?.id`)
- Both DELETE routes use parameterized `sql\`DELETE FROM sessions WHERE sid = ${token}\`` to avoid injection

**Why:** Sessions table is managed by connect-pg-simple; Drizzle ORM doesn't have a typed schema for it. Must use raw sql template to cross-delete.

**How to apply:** When revoking a session always delete from BOTH active_sessions (Drizzle) AND sessions (raw sql template). Never use sql.raw() with interpolated values — use sql\`\` tagged template instead.
