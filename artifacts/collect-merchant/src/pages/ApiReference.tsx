/**
 * The API reference.
 *
 * Rendered from `API_REFERENCE`, the data manifest, so the documentation cannot drift from
 * what a test asserts about it. Each endpoint shows its method, path, the auth it needs,
 * and the notes an integrator must read — the minor-unit contract, the fee-inclusive
 * transfer amount, the webhook verification recipe.
 */
import { API_REFERENCE } from "../lib/apiReference.js";
import { Card } from "../ui.js";

export function ApiReference() {
  return (
    <div>
      <h1>API reference</h1>
      <p className="hint">
        Amounts are integer minor units — <code>500000</code> is ₦5,000.00. Every request is
        authenticated by an API key (<code>Authorization: Bearer pp_sk_…</code>) or, for the
        dashboard, a session cookie.
      </p>
      {API_REFERENCE.map((section) => (
        <Card key={section.title} title={section.title}>
          <ul className="reference">
            {section.endpoints.map((e) => (
              <li key={`${e.method} ${e.path}`}>
                <div className="reference-line">
                  <span className={`method method-${e.method}`}>{e.method}</span>
                  <code className="reference-path">{e.path}</code>
                  <span className="reference-auth">{e.auth}</span>
                </div>
                <p className="reference-summary">{e.summary}</p>
                {e.notes ? (
                  <ul className="reference-notes">
                    {e.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                ) : null}
              </li>
            ))}
          </ul>
        </Card>
      ))}
    </div>
  );
}
