/**
 * The sign-in flow: password, then the second factor.
 *
 * Renders the step the backend says we are at — password, MFA code, or MFA enrolment — and
 * re-asks `/v1/me` on success so the shell re-decides what to show. It never stores a token:
 * the session is an HttpOnly cookie the browser holds.
 *
 * A wrong password and a locked account come back as one identical 401, so this screen shows
 * ONE message for both and cannot be used to discover whether an email exists. The message is
 * deliberately vague for the same reason — being more helpful here would be an enumeration
 * oracle.
 */
import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { Button, ErrorState, FormActions, Notice, TextField } from "@workspace/collect-ui";
import { ApiError } from "../lib/api.js";
import { client } from "../lib/client.js";
import type { SessionView } from "../lib/session.js";

interface LoginResponse {
  readonly status: string;
  readonly otpauthUri?: string;
  readonly secret?: string;
}

export function SignIn({
  view,
  onAuthenticated,
}: {
  readonly view: SessionView;
  readonly onAuthenticated: () => void;
}) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [step, setStep] = useState<SessionView>(view);
  const [enrolment, setEnrolment] = useState<{ secret: string; uri: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = () =>
    run(async () => {
      const response = await client.post<LoginResponse>("/v1/auth/login", { email, password });
      if (response.status === "authenticated") return onAuthenticated();
      if (response.status === "mfa_required") return setStep("mfa_required");
      if (response.status === "mfa_enrollment_required") {
        // Fetch the enrolment secret so the manual key can be shown.
        const setup = await client.post<LoginResponse>("/v1/auth/mfa/setup");
        setEnrolment({ secret: setup.secret ?? "", uri: setup.otpauthUri ?? "" });
        return setStep("mfa_enrolment_required");
      }
      setError("This account is linked to more than one business. Contact support to continue.");
    });

  const submitMfa = () =>
    run(async () => {
      await client.post("/v1/auth/mfa", { code });
      onAuthenticated();
    });

  const submitEnrolment = () =>
    run(async () => {
      await client.post("/v1/auth/mfa/confirm", { code });
      onAuthenticated();
    });

  const passwordStep = step === "signed_out" || step === "loading";

  return (
    <main className="signin">
      <div className="signin__card">
        <div className="signin__brand">
          <span className="brand-mark brand-mark--lg" aria-hidden="true" />
          <span className="signin__brand-name">PulsePay Collect</span>
        </div>

        <h1 className="signin__title">
          {passwordStep
            ? "Sign in"
            : step === "mfa_required"
              ? "Two-factor authentication"
              : "Set up two-factor authentication"}
        </h1>
        <p className="signin__lede">
          {passwordStep
            ? "Use your merchant dashboard credentials."
            : step === "mfa_required"
              ? "Enter the 6-digit code from your authenticator app."
              : "Your role requires a second factor before you can continue."}
        </p>

        {error ? <ErrorState message={error} size="sm" /> : null}

        {passwordStep ? (
          <form
            className="signin__form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitPassword();
            }}
          >
            <TextField
              label="Email"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              autoComplete="username"
              required
              autoFocus
            />
            <TextField
              label="Password"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="current-password"
              required
            />
            <Button type="submit" loading={busy} block size="lg">
              Sign in
            </Button>
          </form>
        ) : null}

        {step === "mfa_required" ? (
          <form
            className="signin__form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitMfa();
            }}
          >
            <TextField
              label="Authentication code"
              inputMode="numeric"
              // `one-time-code` lets a password manager and iOS/Android fill the code, which
              // is the difference between a smooth second factor and a frustrating one.
              autoComplete="one-time-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              required
              autoFocus
              maxLength={8}
            />
            <Button type="submit" loading={busy} block size="lg">
              Verify
            </Button>
          </form>
        ) : null}

        {step === "mfa_enrolment_required" ? (
          <form
            className="signin__form"
            onSubmit={(event) => {
              event.preventDefault();
              void submitEnrolment();
            }}
          >
            <Notice tone="warning" icon={<ShieldCheck size={15} />}>
              Add this key to your authenticator app, then enter the code it shows. The key is
              displayed once.
            </Notice>
            {enrolment ? (
              <input
                className="signin__secret pp-num"
                value={enrolment.secret}
                readOnly
                spellCheck={false}
                aria-label="Authenticator setup key"
                onFocus={(event) => event.currentTarget.select()}
              />
            ) : (
              <p className="signin__lede">Preparing your setup key…</p>
            )}
            <TextField
              label="Authentication code"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(event) => setCode(event.target.value)}
              required
              maxLength={8}
            />
            <FormActions>
              <Button type="submit" loading={busy} block size="lg">
                Confirm
              </Button>
            </FormActions>
          </form>
        ) : null}
      </div>

      <p className="signin__footnote">
        Sandbox and live are separate environments with separate keys and separate money.
      </p>
    </main>
  );
}
