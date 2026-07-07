---
name: React hooks guard pattern
description: All hooks must be called before any conditional return; auth/session guards go after the last hook — violations cause ErrorBoundary crashes on state transitions.
---

## Rule
Every `useState`, `useEffect`, `useQuery`, `useMutation`, `useRef`, `useCallback`, `useToast`, `useAuth`, and custom hooks must be declared unconditionally, before any `if (someState) return <LoadingUI />` guard in a component body.

## Why
React enforces a stable hook call count per component. When a session-check state transitions from `"checking"` to `"ok"` or `"denied"`, early returns before hooks change the count. React detects this, throws a "Rendered more hooks than during previous render" error, and the top-level ErrorBoundary catches it — showing "Something went wrong / Go to Dashboard".

## How to apply
- Pattern for guarded pages (Admin, Settings, etc.):
  1. All hooks (useState, useEffect, useQuery, useMutation, etc.) — unconditional, at top of component.
  2. Derived state (useMemo, computed vars) — unconditional.
  3. Session/auth guard: `if (sessionState === "checking") return <Spinner />;`
  4. Permission guard: `if (sessionState === "denied") { navigate("/"); return null; }`
  5. Main `return ( <JSX> )`.

- Never place a hook after an early return. Even one hook after one early return will cause a crash.
- Move redirects (`window.location.replace`) inside `useEffect`, not during render, to avoid render-time side effects.
