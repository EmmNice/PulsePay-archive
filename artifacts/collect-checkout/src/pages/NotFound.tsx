import { LinkIcon } from "./icons.js";

/**
 * A URL that matches no checkout route.
 *
 * Says so plainly and offers nothing else. There is no "browse" or "home" to send a payer to —
 * this app has no home — and guessing which payment they meant is how somebody pays the wrong
 * invoice.
 */
export function NotFound() {
  return (
    <main className="co-page">
      <div className="co-card">
        <div className="co-centre">
          <span className="co-icon co-icon--neutral" aria-hidden="true">
            <LinkIcon />
          </span>
          <h1 className="co-title">This link is not valid</h1>
          <p className="co-muted">
            Check the link you were given, or ask the merchant to send you a new one.
          </p>
        </div>
      </div>
      <footer className="co-footer">
        <span className="co-brand-mark" aria-hidden="true" />
        Secured by PulsePay
      </footer>
    </main>
  );
}
