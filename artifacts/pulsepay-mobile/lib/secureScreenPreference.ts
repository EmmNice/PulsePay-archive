/** Screenshot blocking (lib/secureScreen.ts): stored "0" means off; unset or anything else means on. */
export function parseBlockScreenshots(raw: string | null | undefined): boolean {
  return raw !== '0';
}
