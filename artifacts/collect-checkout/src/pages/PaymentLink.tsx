/**
 * A shared payment link's terms.
 *
 * READ-ONLY, and that is a product decision as well as a technical one. Turning a link into a
 * payment is a state change on an unauthenticated surface, and the backend deliberately does
 * not expose it yet: the idempotency layer keys on a tenant and a public caller has none, so
 * shipping a public mutation would mean weaker double-submit protection than every
 * authenticated write has. Until that has a proper per-link reservation design, this page shows
 * what the link is for and tells the payer how to proceed — it does not pretend to start a
 * payment it cannot safely start.
 */
import { Clock } from "lucide-react";
import { Money, Notice, Spinner } from "@workspace/collect-ui";
import { useEffect, useState } from "react";
import { ApiError, client } from "../lib/api.js";
import { LinkIcon } from "./icons.js";

interface LinkView {
  readonly id: string;
  readonly title: string;
  readonly description: string | null;
  /** Null when the payer chooses the amount. */
  readonly amount: number | null;
  readonly currency: string;
  readonly merchantName: string;
  readonly active: boolean;
}

type State =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly error: ApiError }
  | { readonly status: "ready"; readonly link: LinkView };

export function PaymentLink({ linkId }: { readonly linkId: string }) {
  const [state, setState] = useState<State>({ status: "loading" });

  useEffect(() => {
    const controller = new AbortController();
    client
      .get<{ link: LinkView }>(`/v1/links/${linkId}`, controller.signal)
      .then((response) => setState({ status: "ready", link: response.link }))
      .catch((caught: unknown) => {
        if (controller.signal.aborted) return;
        setState({
          status: "error",
          error:
            caught instanceof ApiError
              ? caught
              : new ApiError(0, "unknown", "Something went wrong.", false),
        });
      });
    return () => controller.abort();
  }, [linkId]);

  return (
    <main className="co-page">
      <div className="co-card">
        {state.status === "loading" ? (
          <div className="co-centre" role="status" aria-live="polite">
            <Spinner size="lg" label="Loading this payment link" />
            <p className="co-muted">Loading…</p>
          </div>
        ) : null}

        {state.status === "error" ? (
          <div className="co-centre" role="alert">
            <span className="co-icon co-icon--neutral" aria-hidden="true">
              <LinkIcon />
            </span>
            <h1 className="co-title">
              {state.error.isNotFound ? "This link is not valid" : "We could not load this link"}
            </h1>
            <p className="co-muted">
              {state.error.isNotFound
                ? "Check the link you were given, or ask the merchant for a new one."
                : state.error.message}
            </p>
          </div>
        ) : null}

        {state.status === "ready" ? <Terms link={state.link} /> : null}
      </div>
      <footer className="co-footer">
        <span className="co-brand-mark" aria-hidden="true" />
        Secured by PulsePay
      </footer>
    </main>
  );
}

function Terms({ link }: { readonly link: LinkView }) {
  if (!link.active) {
    return (
      <div className="co-centre">
        <span className="co-icon co-icon--neutral" aria-hidden="true">
          <Clock size={26} />
        </span>
        <h1 className="co-title">This link is closed</h1>
        <p className="co-muted">
          {link.merchantName} is no longer accepting payments through it. Ask them for a new link.
        </p>
      </div>
    );
  }

  return (
    <>
      <p className="co-payee">
        Paying <strong>{link.merchantName}</strong>
      </p>
      <div className="co-amount">
        <p className="co-label">{link.title}</p>
        {link.amount === null ? (
          // A payer-chosen amount is a real product state, not missing data.
          <p className="co-amount__open">You choose the amount</p>
        ) : (
          <Money
            minor={link.amount}
            currency={link.currency}
            size="display"
            emphasiseMajor
            className="co-amount__value"
          />
        )}
        {link.description ? <p className="co-amount__note">{link.description}</p> : null}
      </div>

      <Notice tone="info" icon={<LinkIcon />}>
        To pay, ask {link.merchantName} to send you a payment link for this order. You will be
        shown an account number and the exact amount to transfer.
      </Notice>
    </>
  );
}
