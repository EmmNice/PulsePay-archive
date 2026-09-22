# Verification scope: both apps exist, so check both

There are two client apps, not one. `artifacts/pulsepay-web` (Vite + React) and
`artifacts/pulsepay-mobile` (Expo / React Native) are both real, both shipped, and
both sit over `artifacts/api-server`.

Any claim that a change "works" or "passes" must state which of the two it was
checked against. Checking web and reporting the result as if it covered the product
is the specific failure this file exists to prevent — and the same in reverse.

## Default verification set

A fresh sandbox has no `node_modules` in the artifact packages — run `pnpm install`
at the workspace root first, or every command below fails for a reason that has
nothing to do with the change.

Unless the change is provably confined to one app, run all three:

```
pnpm --filter @workspace/pulsepay-web    run typecheck && pnpm --filter @workspace/pulsepay-web    run test
pnpm --filter @workspace/pulsepay-mobile run typecheck && pnpm --filter @workspace/pulsepay-mobile run test
pnpm --filter @workspace/api-server      run typecheck && pnpm --filter @workspace/api-server      run test
```

Whole-workspace equivalent: `pnpm run typecheck` then `pnpm -r --if-present run test`.

Extra per-app gates that are easy to forget:

- web — `pnpm --filter @workspace/pulsepay-web run design-lint` and `run build`
- mobile — a **release** build, not debug. A debug APK loads JS from Metro and goes
  green over broken JavaScript. See `artifacts/pulsepay-mobile/docs/android-build.md`;
  there is no emulator in the sandbox.
- api-server — `pnpm run verify:bundle`

## When a change touches shared ground

Anything in `lib/*` (`api-spec`, `api-zod`, `api-client-react`, `db`, `nigeria`,
`kyc-tier2`, `onboarding-profile`, `statement-period`) or any endpoint in
`artifacts/api-server/src/routes/routes.ts` has two consumers by definition. Grep
both `artifacts/pulsepay-web/src` and `artifacts/pulsepay-mobile` before concluding
a route or type is used in one place only, and typecheck both afterwards.

For customer-facing money actions the parity requirement in `architecture.md` §5
applies: the action exists on both platforms against the identical endpoint, or it
ships on neither. Follow the parity-audit steps in that file rather than
eyeballing it, and check `artifacts/pulsepay-mobile/docs/feature-parity-handoff.md`
for what has already been reconciled.

## Reporting

Name the app and the gate. "Mobile typechecks and its Vitest suite passes; no
release build was produced" is useful. "Tests pass" is not — it hides which app was
tested and how strong the check was.
