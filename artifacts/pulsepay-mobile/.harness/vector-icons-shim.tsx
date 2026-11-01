import React from "react";

/**
 * A harness-only stand-in for `@expo/vector-icons`.
 *
 * The real package pulls in `expo-modules-core`, which imports `TurboModuleRegistry` from
 * 'react-native'; `react-native-web` has no such export, so it cannot load in a browser. The paths
 * below are Feather's, at the same 24x24 viewBox and 2px stroke. Unlisted icons render a visible
 * placeholder square so a missing icon shows in the screenshot.
 * Never import this from the app. It exists only for the Vite alias in `.harness/vite.config.ts`.
 */

const PATHS: Record<string, React.ReactNode> = {
  // Contactless payment arcs.
  wifi: (
    <>
      <path d="M5 12.55a11 11 0 0 1 14.08 0" />
      <path d="M1.42 9a16 16 0 0 1 21.16 0" />
      <path d="M8.53 16.11a6 6 0 0 1 6.95 0" />
      <line x1="12" y1="20" x2="12.01" y2="20" />
    </>
  ),
  "pause-circle": (
    <>
      <circle cx="12" cy="12" r="10" />
      <line x1="10" y1="15" x2="10" y2="9" />
      <line x1="14" y1="15" x2="14" y2="9" />
    </>
  ),
  clock: (
    <>
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </>
  ),
};

function Icon({
  name,
  size = 24,
  color = "currentColor",
}: {
  name: string;
  size?: number;
  color?: string;
}) {
  const path = PATHS[name];
  if (!path) {
    // Visible on purpose, so a missing glyph shows in the screenshot.
    return (
      <span
        style={{
          display: "inline-block",
          width: size,
          height: size,
          border: `1px dashed ${color}`,
          boxSizing: "border-box",
        }}
        title={`unshimmed icon: ${name}`}
      />
    );
  }
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke={color}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      style={{ display: "block" }}
    >
      {path}
    </svg>
  );
}

/** `glyphMap` exists so `keyof typeof Feather.glyphMap` still type-checks. */
Icon.glyphMap = PATHS as Record<string, unknown>;

export const Feather = Icon;
export const Ionicons = Icon;
export const MaterialIcons = Icon;
export const MaterialCommunityIcons = Icon;
export default { Feather: Icon, Ionicons: Icon, MaterialIcons: Icon, MaterialCommunityIcons: Icon };
