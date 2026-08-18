/**
 * Icons used outside the main checkout page.
 *
 * Re-exported through a tiny module so a page imports one name rather than reaching into
 * `lucide-react` with a size and stroke width each time — that is how icon sizing drifts.
 */
import { Link2 } from "lucide-react";

export function LinkIcon() {
  return <Link2 size={26} strokeWidth={1.75} />;
}
