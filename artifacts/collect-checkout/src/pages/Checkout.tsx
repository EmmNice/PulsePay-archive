/**
 * The checkout page — what a payer actually sees.
 *
 * MOBILE-FIRST, because a payer following a link from WhatsApp or an invoice is on a phone.
 * One column, one large figure, one obvious action: copy the account number and send the money
 * from their banking app.
 *
 * THE AMOUNT SHOWN IS `amountToSend`, never the order total. That single decision is what
 * stops an underpayment the provider would auto-reverse, and it comes from a tested pure
 * function rather than from reading a field inline here.
 */
import { AlertCircle, Building2, Check, Clock, Copy, Hash, ShieldCheck } from "lucide-react";
import { useState } from "react";
import { Button, Money, Notice, Spinner } from "@workspace/collect-ui";
import {
  type CheckoutView,
  amountToSend,
  checkoutPhase,
  hasTransferSurcharge,
  surchargeMinor,
} from "../lib/checkout.js";
import { useCheckout } from "../lib/useCheckout.js";

export function Checkout({ paymentId }: { readonly paymentId: string }) {
  const state = useCheckout(paymentId);

  if (state.status === "loading") {
    return (
      <Shell>
        <div className="co-centre" role="status" aria-live="polite">
          <Spinner size="lg" label="Loading your payment" />
          <p className="co-muted">Loading your payment…</p>
        </div>
      </Shell>
    );
  }

  if (state.status === "error") {
    const notFound = state.error.isNotFound;
    return (
      <Shell>
        <div className="co-centre" role="alert">
          <span className="co-icon co-icon--danger" aria-hidden="true">
            <AlertCircle size={26} />
          </span>
          <h1 className="co-title">{notFound ? "This payment link is not valid" : "We could not load this payment"}</h1>
          <p className="co-muted">
            {notFound
              ? "The link may be mistyped or no longer available. Ask the merchant for a new one."
              : state.error.message}
          </p>
          {/* A retry is offered only when retrying could plausibly help. */}
          {!notFound ? (
            <Button variant="secondary" onClick={state.reload}>
              Try again
            </Button>
          ) : null}
        </div>
      </Shell>
    );
  }

  const checkout = state.checkout;
  const phase = checkoutPhase(checkout);

  return (
    <Shell>
      <p className="co-payee">
        Paying <strong>{checkout.merchantName}</strong>
      </p>

      {phase === "awaiting_payment" ? <AwaitingPayment checkout={checkout} /> : null}
      {phase === "verifying" ? <Verifying checkout={checkout} /> : null}
      {phase === "paid" ? <Paid checkout={checkout} /> : null}
      {phase === "failed" ? <Failed checkout={checkout} /> : null}
      {phase === "closed" ? <Closed checkout={checkout} /> : null}
    </Shell>
  );
}

function Shell({ children }: { readonly children: React.ReactNode }) {
  return (
    <main className="co-page">
      <div className="co-card">{children}</div>
      <footer className="co-footer">
        <span className="co-brand-mark" aria-hidden="true" />
        Secured by PulsePay
      </footer>
    </main>
  );
}

/** The main event: what to send, and where. */
function AwaitingPayment({ checkout }: { readonly checkout: CheckoutView }) {
  const send = amountToSend(checkout);
  const transfer = checkout.transfer;
  if (send === null || !transfer) return <Closed checkout={checkout} />;

  return (
    <>
      <div className="co-amount">
        <p className="co-label" id="co-amount-label">
          Transfer exactly
        </p>
        {/*
          The fee-inclusive figure, rendered large with the kobo smaller. `aria-describedby`
          points at the label so a screen reader announces what the number means.
        */}
        <Money
          minor={send}
          currency={transfer.currency}
          size="display"
          emphasiseMajor
          className="co-amount__value"
        />
        {hasTransferSurcharge(checkout) ? (
          <p className="co-amount__note">
            Includes a{" "}
            <Money minor={surchargeMinor(checkout) ?? 0} currency={transfer.currency} size="sm" />{" "}
            transfer fee on your{" "}
            <Money minor={checkout.amount} currency={checkout.currency} size="sm" /> order.
          </p>
        ) : null}
      </div>

      <Notice tone="warning" icon={<AlertCircle size={15} />}>
        Send this exact amount. A different amount may be returned to you automatically.
      </Notice>

      <dl className="co-details">
        <DetailRow icon={<Building2 size={15} />} label="Bank" value={transfer.bankName || "—"} />
        <CopyRow label="Account number" value={transfer.accountNumber} />
        {transfer.accountName ? (
          <DetailRow icon={<Hash size={15} />} label="Account name" value={transfer.accountName} />
        ) : null}
      </dl>

      <ol className="co-steps">
        <li>Open your bank app and make a transfer to the account above.</li>
        <li>Send the exact amount shown.</li>
        <li>Keep this page open — it updates by itself once we receive your payment.</li>
      </ol>

      {transfer.expiresAt ? (
        <p className="co-expiry">
          <Clock size={14} aria-hidden="true" />
          These details expire {formatExpiry(transfer.expiresAt)}.
        </p>
      ) : null}

      <p className="co-watching" role="status" aria-live="polite">
        <Spinner size="xs" />
        Waiting for your transfer…
      </p>
    </>
  );
}

/**
 * The payer has sent money and the outcome is not yet established.
 *
 * Deliberately NOT presented as a failure or a success. The backend refuses to call an unknown
 * provider outcome either; telling the payer it failed would invite a second payment, and
 * telling them it succeeded would be a lie.
 */
function Verifying({ checkout }: { readonly checkout: CheckoutView }) {
  return (
    <div className="co-centre">
      <span className="co-icon co-icon--pending" aria-hidden="true">
        <Spinner size="md" />
      </span>
      <h1 className="co-title">Confirming your payment</h1>
      <p className="co-muted">
        We have seen your transfer and are confirming it with the bank. This usually takes a few
        seconds. You do not need to send anything again.
      </p>
      <p className="co-order">
        {checkout.merchantName} · <Money minor={checkout.amount} currency={checkout.currency} />
      </p>
    </div>
  );
}

function Paid({ checkout }: { readonly checkout: CheckoutView }) {
  return (
    <div className="co-centre">
      <span className="co-icon co-icon--success" aria-hidden="true">
        <Check size={26} strokeWidth={2.5} />
      </span>
      <h1 className="co-title">Payment received</h1>
      <p className="co-muted">
        Thank you. {checkout.merchantName} has been notified and your payment is complete.
      </p>
      <p className="co-order">
        <Money minor={checkout.amount} currency={checkout.currency} size="lg" />
        {checkout.description ? <span className="co-order__desc">{checkout.description}</span> : null}
      </p>
      <Notice tone="success" icon={<ShieldCheck size={15} />}>
        You can safely close this page. Keep your bank's transfer receipt as your record.
      </Notice>
    </div>
  );
}

function Failed({ checkout }: { readonly checkout: CheckoutView }) {
  return (
    <div className="co-centre" role="alert">
      <span className="co-icon co-icon--danger" aria-hidden="true">
        <AlertCircle size={26} />
      </span>
      <h1 className="co-title">This payment did not go through</h1>
      <p className="co-muted">
        No money has been taken. If you were charged, it will be returned automatically. Ask{" "}
        {checkout.merchantName} for a new payment link to try again.
      </p>
    </div>
  );
}

function Closed({ checkout }: { readonly checkout: CheckoutView }) {
  return (
    <div className="co-centre">
      <span className="co-icon co-icon--neutral" aria-hidden="true">
        <Clock size={26} />
      </span>
      <h1 className="co-title">This payment is no longer open</h1>
      <p className="co-muted">
        The transfer window has closed, so please do not send money to any account you were shown
        earlier. Ask {checkout.merchantName} for a new payment link.
      </p>
    </div>
  );
}

function DetailRow({
  icon,
  label,
  value,
}: {
  readonly icon: React.ReactNode;
  readonly label: string;
  readonly value: string;
}) {
  return (
    <div className="co-detail">
      <dt className="co-detail__label">
        <span aria-hidden="true">{icon}</span>
        {label}
      </dt>
      <dd className="co-detail__value">{value}</dd>
    </div>
  );
}

/**
 * The account number, with a copy button.
 *
 * The single most-used control on this page: typing a ten-digit account number into a banking
 * app by hand is where payers make mistakes. Grouped in threes for readability, but copied as
 * the raw digits — a copied value with spaces in it is rejected by most bank apps.
 */
function CopyRow({ label, value }: { readonly label: string; readonly value: string }) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused; the number is on screen and selectable regardless.
      setCopied(false);
    }
  };

  return (
    <div className="co-detail co-detail--copy">
      <dt className="co-detail__label">
        <span aria-hidden="true">
          <Hash size={15} />
        </span>
        {label}
      </dt>
      <dd className="co-detail__value">
        <span className="co-account pp-num">{groupDigits(value)}</span>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void copy()}
          leadingIcon={copied ? <Check size={14} /> : <Copy size={14} />}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </dd>
    </div>
  );
}

/** `7825036221` → `782 503 6221`. Display only; the copied value stays unformatted. */
function groupDigits(value: string): string {
  return value.replace(/(\d{3})(\d{3})(\d+)/, "$1 $2 $3");
}

function formatExpiry(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "soon";
  return `at ${date.toLocaleString("en-GB", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })}`;
}
