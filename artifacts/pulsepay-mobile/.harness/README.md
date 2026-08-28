# Render harness

Renders the mobile components in a browser so their **layout and artwork can be
looked at**, not just type-checked.

```bash
# from artifacts/pulsepay-mobile
../pulsepay-web/node_modules/.bin/vite build --config .harness/vite.config.ts
node .harness/dist/ssr.mjs        # writes .harness/dist/render.html
```

Then open `render.html`, or screenshot it with browser automation.

## Why this exists

Card artwork was shipped twice on the strength of type-checking alone, with the
caveat "I cannot see how this renders". That was true of a device build and false
of the components: `react-native-web` is already a dependency, and every native
module the card visuals touch — `expo-linear-gradient`, `react-native-svg`,
`@expo/vector-icons` — ships a web implementation.

The first render found two defects that no test would have caught:

1. **The holder name was truncated.** `maxWidth: 96` on the embossed name turned
   "GODSON CHUKWUEMEKA" into "GODSON CHUK…" while leaving empty space beside it.
2. **The frozen overlay collided with the card number.** "CARD FROZEN" rendered
   straight through `•••• •••• •••• 5647`; neither was readable, which defeats the
   entire purpose of the overlay.

## What it proves, and what it does not

**Does:** the flexbox layout, whether the 16-digit PAN fits on one line, whether
the four-column bottom row collides at phone width, gradient stops and direction,
the SVG geometry of the EMV chip and the network mark, and every colour value.

**Does NOT:** Yoga's layout on a real device (this is the browser's flexbox — very
close, not identical), native shadow rendering, or `aspectRatio` rounding on real
hardware.

**It is not a substitute for testing on a handset, and must never be described as
one.**

## How it works, and the three substitutions

`AppRegistry.getApplication()` is react-native-web's official SSR hook: it runs the
REAL components through the REAL StyleSheet-to-CSS compiler and returns markup plus
exactly the CSS those components used. SSR rather than a client bundle because the
browser automation in this environment cannot reach the sandbox — `localhost` is in
another network namespace, `file://` is blocked, and the page-evaluation context has
no filesystem — so the page has to be handed over as a small string.

Three things are swapped out, each because it depends on the native bridge:

| Substitution | Why |
|---|---|
| `react-native` → `react-native-web` | The point of the harness. |
| `@expo/vector-icons` → `vector-icons-shim.tsx` | Pulls in `expo-font` → `expo-modules-core` → `TurboModuleRegistry`, which `react-native-web` does not implement. The shim uses Feather's own path data at the same viewBox and stroke width. |
| `@/lib/secureStorage` → `secure-storage-shim.ts` | Reaches for `expo-secure-store` (Keychain/Keystore) and lands on the same bridge. `ThemeContext` reads it and `useColors` reads `ThemeContext`, so without a substitute nothing renders. |

`react-native-svg` and `expo-linear-gradient` are **not** substituted — both ship
real web implementations, so the chip, the Mastercard mark and every gradient in the
screenshot are the genuine article.

One extra wrinkle: several Expo packages ship JSX inside `.js` files, which Rollup
parses as plain JavaScript and chokes on. The `jsxInNodeModules` plugin runs esbuild
over those. Metro does not hit this because it Babels `node_modules` by default.
