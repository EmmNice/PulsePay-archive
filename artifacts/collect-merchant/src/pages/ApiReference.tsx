/**
 * The API reference.
 *
 * Rendered from `API_REFERENCE`, the data manifest, so the documentation cannot drift from
 * what a test asserts about it. An endpoint appears here because it is implemented — this is
 * not an aspirational spec.
 */
import { Info } from "lucide-react";
import { Badge, Card, Notice } from "@workspace/collect-ui";
import { API_REFERENCE } from "../lib/apiReference.js";
import { PageHeader } from "./shared.js";

export function ApiReference() {
  return (
    <div className="pp-stack">
      <PageHeader
        title="API reference"
        lede="Every endpoint the Collection API implements, with the contracts an integrator must know."
      />

      <Notice tone="info" icon={<Info size={15} />}>
        Amounts are integer minor units: <code>500000</code> is ₦5,000.00. Authenticate with an
        API key (<code>Authorization: Bearer pp_sk_…</code>) or, for the dashboard, the session
        cookie. Money-moving writes require an <code>X-Idempotency-Key</code>.
      </Notice>

      {API_REFERENCE.map((section) => (
        <Card key={section.title} title={section.title} pad="flush">
          <ul className="reference">
            {section.endpoints.map((endpoint) => (
              <li className="reference__item" key={`${endpoint.method} ${endpoint.path}`}>
                <div className="reference__line">
                  <span className={`reference__method reference__method--${endpoint.method}`}>
                    {endpoint.method}
                  </span>
                  <code className="reference__path">{endpoint.path}</code>
                  <Badge tone="neutral" className="reference__auth">
                    {endpoint.auth}
                  </Badge>
                </div>
                <p className="reference__summary">{endpoint.summary}</p>
                {endpoint.notes ? (
                  <ul className="reference__notes">
                    {endpoint.notes.map((note) => (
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
