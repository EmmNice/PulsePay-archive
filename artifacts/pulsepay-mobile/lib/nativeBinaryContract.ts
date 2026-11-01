export const SHIPPED_VERSION_CODE = 25;

export const SHIPPED_IOS_BUILD_NUMBER: string | null = null;

export const MODULES_IN_BINARY: readonly string[] = [
  "@react-native-async-storage/async-storage",
  "expo",
  "expo-application",
  "expo-audio",
  "expo-blur",
  "expo-build-properties",
  "expo-camera",
  "expo-clipboard",
  "expo-constants",
  "expo-contacts",
  "expo-dev-client",
  "expo-file-system",
  "expo-font",
  "expo-haptics",
  "expo-image",
  "expo-image-manipulator",
  "expo-image-picker",
  "expo-linear-gradient",
  "expo-linking",
  "expo-local-authentication",
  "expo-navigation-bar",
  "expo-notifications",
  "expo-print",
  "expo-router",
  "expo-screen-capture",
  "expo-secure-store",
  "expo-sharing",
  "expo-speech",
  "expo-speech-recognition",
  "expo-splash-screen",
  "expo-symbols",
  "expo-system-ui",
  "expo-updates",
  "expo-web-browser",
  "jail-monkey",
  "react-native",
  "react-native-gesture-handler",
  "react-native-keyboard-controller",
  "react-native-qrcode-svg",
  "react-native-reanimated",
  "react-native-safe-area-context",
  "react-native-screens",
  "react-native-ssl-public-key-pinning",
  "react-native-svg",
  "react-native-view-shot",
  "react-native-web",
  "react-native-worklets",
] as const;

export const DEFERRED_UNTIL_NATIVE_BUILD: ReadonlyArray<{
  needs: readonly string[];
  what: string;
  why: string;
  restoreIn: string;
}> = [
  {
    needs: ["expo-document-picker"],
    what:
      "Attaching a PDF as proof of a name correction — the 'Choose a file' source in " +
      "lib/proofPicker.ts. Everything except the import and the launch call is written and " +
      "tested: availableProofSources() already filters the source out by consulting " +
      "MODULES_IN_BINARY, and proofFormatsNote() already downgrades the copy from " +
      "'PNG, JPG, PDF (Max 5MB)' to 'PNG or JPG (Max 5MB)' while it is absent. Adding the " +
      "package to package.json AND to MODULES_IN_BINARY turns the option and the copy on by " +
      "itself; the only code to write is the DocumentPicker.getDocumentAsync call in " +
      "attachProof, which hands its result to the existing proofFromAsset().",
    why:
      "Without it the mobile app can only attach photographs. A court affidavit or a NIN slip " +
      "that a customer holds as a PDF — which is how they arrive by email — cannot be " +
      "submitted from the phone at all, so those customers have to find a computer to correct " +
      "the spelling of their own name. The server already accepts PDFs and verifies them by " +
      "magic bytes (api-server/src/documentBytes.ts), and the web client already offers them.",
    restoreIn: "lib/proofPicker.ts",
  },
  {
    needs: ["expo-device"],
    what:
      "Device models on iOS ONLY. Android is done and ships over the air: Platform.constants " +
      "on Android carries Model / Brand / Manufacturer and comes from react-native itself, so " +
      "lib/deviceModelSource.ts needed no native module at all. PlatformConstantsIOS has " +
      "systemName, osVersion and interfaceIdiom and no model, so pickDeviceModel() returns " +
      "null for iOS and those sessions keep the server-derived platform label. The only code " +
      "to write is a Device.modelName read for the iOS branch of pickDeviceModel — " +
      "everything downstream (the X-Device-Model header, the server sanitise-and-pin in " +
      "api-server/src/deviceModel.ts, the active_sessions.device_model column, and the row " +
      "rendering in lib/securityLogic.ts) is already live and platform-agnostic.",
    why:
      "Low urgency by construction: no iOS binary has ever been built " +
      "(SHIPPED_IOS_BUILD_NUMBER is null), so no iOS customer is currently seeing a vague " +
      "label. This is a note for whoever ships the first iOS build, not a gap in the live " +
      "product. Do NOT reach for interfaceIdiom as a substitute — \"iPhone\" is true of every " +
      "iPhone ever made, so it adds no way to tell two of them apart, which is the entire " +
      "problem the feature solves.",
    restoreIn: "lib/deviceModelSource.ts",
  },
];
