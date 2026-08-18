/**
 * Signing in.
 *
 * Three forms, one per session state, because they ask for different things and a single
 * form with conditional fields gets the autofill and the accessibility wrong:
 *
 *   1. Password.
 *   2. Enrol an authenticator — first sign-in only. MFA is mandatory for every staff role,
 *      so there is no way past this step.
 *   3. A code.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO
 *
 * It does not tell the caller whether an email address exists. The API returns one
 * indistinguishable response for a wrong password, an unknown address, a locked account
 * and a disabled one — so this shows exactly what it was told and adds no inference of
 * its own. A helpful "no account found" here would hand an attacker PulsePay's staff
 * directory.
 */
import { type FormEvent, useCallback, useState } from "react";
import { Button, Card, Notice, TextField } from "@workspace/collect-ui";
import { KeyRound, ShieldCheck, Smartphone } from "lucide-react";
import { ApiError, NetworkError } from "../lib/api.js";
import { useSession } from "../lib/session.js";

function messageFor(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof NetworkError) {
    return "The admin API could not be reached. Nothing was submitted.";
  }
  return "An unexpected error occurred.";
}

export function SignIn() {
  const { state, signIn, submitCode, beginEnrolment, confirmEnrolment } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [enrolment, setEnrolment] = useState<{ secret: string; uri: string } | null>(null);

  const submitPassword = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      setBusy(true);
      setError(null);
      try {
        await signIn(email, password);
        // Cleared immediately on success so the value does not sit in component state for
        // the rest of the session.
        setPassword("");
      } catch (thrown) {
        setError(messageFor(thrown));
      } finally {
        setBusy(false);
      }
    },
    [email, password, signIn],
  );

  const startEnrolment = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      setEnrolment(await beginEnrolment());
    } catch (thrown) {
      setError(messageFor(thrown));
    } finally {
      setBusy(false);
    }
  }, [beginEnrolment]);

  const submit = useCallback(
    async (event: FormEvent, action: (value: string) => Promise<void>) => {
      event.preventDefault();
      setBusy(true);
      setError(null);
      try {
        await action(code);
        setCode("");
      } catch (thrown) {
        setError(messageFor(thrown));
      } finally {
        setBusy(false);
      }
    },
    [code],
  );

  const pendingEnrolment = state.status === "pending_mfa" && state.enrolmentRequired;

  return (
    <div className="ad-signin">
      <Card
        title={
          <span className="ad-signin__brand">
            <span className="brand-mark" aria-hidden="true" />
            Collect Admin
          </span>
        }
        description="PulsePay Payment Collection — platform operations. Staff access only."
      >
        {error ? (
          <Notice tone="warning">
            <strong>Sign-in failed</strong>
            <p>{error}</p>
          </Notice>
        ) : null}

        {state.status === "anonymous" || state.status === "loading" ? (
          <form className="pp-stack" onSubmit={submitPassword}>
            <TextField
              label="Work email"
              name="email"
              type="email"
              value={email}
              autoComplete="username"
              required
              onChange={(event) => setEmail(event.target.value)}
            />
            <TextField
              label="Password"
              name="password"
              type="password"
              value={password}
              autoComplete="current-password"
              required
              onChange={(event) => setPassword(event.target.value)}
            />
            <Button type="submit" loading={busy} leadingIcon={<KeyRound size={16} />}>
              Continue
            </Button>
            <p className="ad-muted">
              A password alone grants nothing. Every account must also present a
              second&nbsp;factor.
            </p>
          </form>
        ) : null}

        {pendingEnrolment ? (
          <div className="pp-stack">
            <Notice tone="info">
              <strong>Set up your authenticator</strong>
              <p>
                This account has no second factor yet. Every staff role requires one, so this
                step cannot be skipped.
              </p>
            </Notice>

            {enrolment ? (
              <form className="pp-stack" onSubmit={(event) => submit(event, confirmEnrolment)}>
                <p>
                  Add this secret to your authenticator app, then enter the code it shows.
                </p>
                {/*
                  Shown once and never retrievable. The API stores only the encrypted
                  secret and there is no endpoint that returns it again — a lost secret is
                  a reset by a super admin, not a lookup.
                */}
                <code className="ad-secret" aria-label="Authenticator secret">
                  {enrolment.secret}
                </code>
                <TextField
                  label="Six-digit code"
                  name="code"
                  value={code}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  required
                  onChange={(event) => setCode(event.target.value)}
                />
                <Button type="submit" loading={busy} leadingIcon={<ShieldCheck size={16} />}>
                  Confirm and sign in
                </Button>
              </form>
            ) : (
              <Button onClick={startEnrolment} loading={busy} leadingIcon={<Smartphone size={16} />}>
                Generate my secret
              </Button>
            )}
          </div>
        ) : null}

        {state.status === "pending_mfa" && !state.enrolmentRequired ? (
          <form className="pp-stack" onSubmit={(event) => submit(event, submitCode)}>
            <p>Enter the current code from your authenticator app.</p>
            <TextField
              label="Six-digit code"
              name="code"
              value={code}
              inputMode="numeric"
              autoComplete="one-time-code"
              required
              onChange={(event) => setCode(event.target.value)}
            />
            <Button type="submit" loading={busy} leadingIcon={<ShieldCheck size={16} />}>
              Sign in
            </Button>
            <p className="ad-muted">
              Each code can be used once. If you have just used this one, wait for the next.
            </p>
          </form>
        ) : null}
      </Card>
    </div>
  );
}
