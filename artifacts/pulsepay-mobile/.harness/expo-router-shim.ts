/**
 * `expo-router`, shimmed to inert navigation.
 *
 * ## Why it needs shimming at all
 *
 * The real package is published as CommonJS and its entry does
 * `Object.defineProperty(exports, "__esModule", ...)` at module scope. Rolled into the harness's ESM
 * bundle that becomes `ReferenceError: exports is not defined in ES module scope`, and — because it
 * is one shared bundle — it takes down every scene, not only the one that imported it. It also drags
 * in `expo-linking` and `react-native-screens`, both of which land back on
 * `expo-modules-core`/TurboModuleRegistry, which genuinely cannot load outside a native runtime.
 *
 * ## Why replacing it costs this harness nothing
 *
 * The harness renders one component at a time to LOOK at it. Navigation is the one thing it can
 * never exercise: there is no navigator mounted, no route tree and nothing to navigate to. A
 * `router.replace` in a button handler is dead weight here whether it is real or stubbed — what is
 * under inspection is the copy and the layout around it.
 *
 * The calls are recorded rather than discarded so a scene could assert on them later if that ever
 * becomes the point.
 */
export const navigations: { method: string; href: unknown }[] = [];

const record = (method: string) => (href?: unknown) => {
  navigations.push({ method, href });
};

export const router = {
  push: record('push'),
  replace: record('replace'),
  back: record('back'),
  dismiss: record('dismiss'),
  dismissAll: record('dismissAll'),
  setParams: record('setParams'),
  navigate: record('navigate'),
};

export const useRouter = () => router;
export const useLocalSearchParams = () => ({});
export const useSearchParams = () => ({});
export const usePathname = () => '/';
export const useSegments = () => [] as string[];
export const useFocusEffect = () => {};
export const useNavigation = () => ({ setOptions: () => {} });
