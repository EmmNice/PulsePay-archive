/**
 * Preset avatar look, shared in spirit with the mobile app (lib/profileLogic.ts there): calm faces,
 * natural skin and hair colours, no novelty accessories.
 */
export const AVATAR_STYLE_PARAMS = [
  "backgroundColor=b6e3f4,c0aede,d1d4f9,ffd5dc,ffdfbf",
  "radius=50",
  "mouth=smile,default",
  "eyes=default,happy",
  "eyebrows=default,defaultNatural",
  "skinColor=614335,d08b5b,ae5d29,edb98a,ffdbb4",
  "hairColor=2c1b18,4a312c,724133,a55728,b58143,d6b370,e8e1e1",
  "accessoriesProbability=0",
  "facialHairProbability=15",
].join("&");

export function dicebearAvatarUrl(seed: string): string {
  return `https://api.dicebear.com/9.x/avataaars/svg?seed=${encodeURIComponent(seed)}&${AVATAR_STYLE_PARAMS}`;
}

/** Shows a preset chosen under the old look in the new one; uploaded photos pass through. */
export function standardAvatarUrl<T extends string | null | undefined>(url: T): T | string {
  if (!url || !url.startsWith("https://api.dicebear.com/") || !url.includes("/avataaars/")) return url;
  try {
    const seed = new URL(url).searchParams.get("seed");
    return seed ? dicebearAvatarUrl(seed) : url;
  } catch {
    return url;
  }
}
