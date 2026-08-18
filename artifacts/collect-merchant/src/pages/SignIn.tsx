/**
 * The sign-in flow: password, then the second factor.
 *
 * Renders the step the backend says we are at — password, MFA code, or MFA enrolment — and
 * re-asks `/v1/me` on success so the shell re-decides what to show. It never stores a
 * token: the session is an HttpOnly cookie the browser holds. A wrong password and a
 * locked account come back as one identical 401, so this screen shows one message for both
 * and cannot be used to tell whether an email exists.
 */
import { useState } from "react";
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
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Something went wrong.");
    } finally {
      setBusy(false);
    }
  };

  const submitPassword = () =>
    run(async () => {
      const res = await client.post<LoginResponse>("/v1/auth/login", { email, password });
      if (res.status === "authenticated") return onAuthenticated();
      if (res.status === "mfa_required") return setStep("mfa_required");
      if (res.status === "mfa_enrollment_required") {
        // Fetch the enrolment secret to show the QR/manual key.
        const setup = await client.post<LoginResponse>("/v1/auth/mfa/setup");
        setEnrolment({ secret: setup.secret ?? "", uri: setup.otpauthUri ?? "" });
        return setStep("mfa_enrolment_required");
      }
      setError("This account is linked to more than one business; contact support.");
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

  return (
    <div className="signin">
      <div className="signin-card">
        <h1>PulsePay Collect</h1>
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}

        {step === "signed_out" || step === "loading" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitPassword();
            }}
          >
            <label>
              Email
              <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="username" required />
            </label>
            <label>
              Password
              <input
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete="current-password"
                required
              />
            </label>
            <button type="submit" disabled={busy}>
              Sign in
            </button>
          </form>
        ) : null}

        {step === "mfa_required" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitMfa();
            }}
          >
            <p>Enter the 6-digit code from your authenticator app.</p>
            <label>
              Code
              <input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="one-time-code" required />
            </label>
            <button type="submit" disabled={busy}>
              Verify
            </button>
          </form>
        ) : null}

        {step === "mfa_enrolment_required" ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void submitEnrolment();
            }}
          >
            <p>Set up two-factor authentication. Add this secret to your authenticator app:</p>
            {enrolment ? <code className="secret">{enrolment.secret}</code> : <p>Loading…</p>}
            <label>
              Code
              <input inputMode="numeric" value={code} onChange={(e) => setCode(e.target.value)} required />
            </label>
            <button type="submit" disabled={busy}>
              Confirm
            </button>
          </form>
        ) : null}
      </div>
    </div>
  );
}
