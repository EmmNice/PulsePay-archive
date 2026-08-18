/**
 * Loading a checkout, and watching it for an outcome.
 *
 * POLLING IS SAFE HERE and it is worth being explicit about why: every request this hook makes
 * is a GET through a client that cannot do anything else, so refreshing or watching a checkout
 * cannot move money. What polling buys is the thing a payer most wants — the page updating by
 * itself once their transfer lands, instead of them wondering whether to send it again.
 *
 * It stops the moment the payment is terminal (`shouldPoll`), and backs off as the wait
 * lengthens (`pollDelayMs`), so an abandoned tab does not hammer the API. Both decisions are
 * pure functions tested in `checkout.test.ts`.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, client } from "./api.js";
import {
  type CheckoutResponse,
  type CheckoutView,
  checkoutPhase,
  pollDelayMs,
  shouldPoll,
} from "./checkout.js";

export type CheckoutState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "ready"; readonly checkout: CheckoutView };

export function useCheckout(paymentId: string): CheckoutState & { readonly reload: () => void } {
  const [state, setState] = useState<CheckoutState>({ status: "loading" });
  const [nonce, setNonce] = useState(0);
  // When this view was first opened, for the poll back-off.
  const openedAt = useRef(Date.now());

  const load = useCallback(
    async (signal: AbortSignal): Promise<CheckoutView | null> => {
      try {
        const response = await client.get<CheckoutResponse>(`/v1/checkout/${paymentId}`, signal);
        setState({ status: "ready", checkout: response.checkout });
        return response.checkout;
      } catch (caught) {
        if (signal.aborted) return null;
        setState({
          status: "error",
          error:
            caught instanceof ApiError
              ? caught
              : new ApiError(0, "unknown", "Something went wrong.", false),
        });
        return null;
      }
    },
    [paymentId],
  );

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = true;

    const tick = async () => {
      const checkout = await load(controller.signal);
      if (!live || !checkout) return;

      const phase = checkoutPhase(checkout);
      if (!shouldPoll(phase)) return;

      timer = setTimeout(() => void tick(), pollDelayMs(phase, Date.now() - openedAt.current));
    };

    void tick();

    return () => {
      live = false;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [load, nonce]);

  return { ...state, reload: () => setNonce((value) => value + 1) };
}
