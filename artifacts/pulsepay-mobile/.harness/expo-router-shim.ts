/**
 * `expo-router`, shimmed to inert navigation.
 *
 * The real package is CommonJS and sets `exports.__esModule` at module scope, which throws in the
 * harness's shared ESM bundle and breaks every scene. It also pulls in `expo-modules-core`, which
 * cannot load outside a native runtime. The harness mounts no navigator, so nothing is lost. Calls
 * are recorded so a scene can assert on them.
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
