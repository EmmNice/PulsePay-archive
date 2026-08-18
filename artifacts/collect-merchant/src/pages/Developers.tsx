/**
 * The developer dashboard: API keys and webhook endpoints.
 *
 * Both surfaces share one hard rule — a secret is shown ONCE, at creation. There is no
 * "reveal" button anywhere, because the backend stores only a hash and cannot return it;
 * the UI reflects that truth rather than implying a secret can be fetched again.
 */
import { useState } from "react";
import { ApiError, newIdempotencyKey } from "../lib/api.js";
import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Card, Loaded } from "../ui.js";

interface ApiKey {
  readonly id: string;
  readonly label: string | null;
  readonly scopes: readonly string[];
  readonly last4: string;
  readonly revokedAt: string | null;
}
interface ApiKeysResponse {
  readonly apiKeys: readonly ApiKey[];
}
interface WebhookEndpoint {
  readonly id: string;
  readonly url: string;
  readonly events: readonly string[];
  readonly isActive: boolean;
  readonly secretLast4: string;
}
interface EndpointsResponse {
  readonly webhookEndpoints: readonly WebhookEndpoint[];
}

export function Developers() {
  return (
    <div>
      <h1>Developers</h1>
      <ApiKeys />
      <WebhookEndpoints />
    </div>
  );
}

function ApiKeys() {
  const state = useApi<ApiKeysResponse>(() => client.get("/v1/api_keys"), []);
  const [label, setLabel] = useState("");
  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setError(null);
    try {
      const res = await client.post<{ secret: string }>(
        "/v1/api_keys",
        { label: label || "Untitled key", scopes: ["payments:read", "payments:write"] },
        { idempotencyKey: newIdempotencyKey() },
      );
      setFreshSecret(res.secret);
      setLabel("");
      state.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not create the key.");
    }
  };

  const revoke = async (id: string) => {
    setError(null);
    try {
      await client.delete(`/v1/api_keys/${id}`);
      state.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not revoke the key.");
    }
  };

  return (
    <Card title="API keys">
      {error ? <p className="error">{error}</p> : null}
      {freshSecret ? (
        <div className="secret-reveal">
          <p>
            <strong>Copy this secret now.</strong> It is shown once and cannot be retrieved
            again.
          </p>
          <code className="secret">{freshSecret}</code>
          <button type="button" onClick={() => setFreshSecret(null)}>
            I have copied it
          </button>
        </div>
      ) : null}
      <div className="create-row">
        <input placeholder="Key label" value={label} onChange={(e) => setLabel(e.target.value)} />
        <button type="button" onClick={() => void create()}>
          Create key
        </button>
      </div>
      <Loaded state={state} empty={(d) => d.apiKeys.length === 0}>
        {(data) => (
          <table className="table">
            <thead>
              <tr>
                <th>Label</th>
                <th>Secret</th>
                <th>Scopes</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {data.apiKeys.map((k) => (
                <tr key={k.id} className={k.revokedAt ? "revoked" : ""}>
                  <td>{k.label ?? "—"}</td>
                  <td>
                    <code>…{k.last4}</code>
                  </td>
                  <td>{k.scopes.join(", ")}</td>
                  <td>
                    {k.revokedAt ? (
                      <span className="muted">Revoked</span>
                    ) : (
                      <button type="button" onClick={() => void revoke(k.id)}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Loaded>
    </Card>
  );
}

function WebhookEndpoints() {
  const state = useApi<EndpointsResponse>(() => client.get("/v1/webhook_endpoints"), []);
  const [url, setUrl] = useState("");
  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const create = async () => {
    setError(null);
    try {
      const res = await client.post<{ signingSecret: string }>(
        "/v1/webhook_endpoints",
        { url },
        { idempotencyKey: newIdempotencyKey() },
      );
      setFreshSecret(res.signingSecret);
      setUrl("");
      state.reload();
    } catch (e) {
      setError(e instanceof ApiError ? e.message : "Could not add the endpoint.");
    }
  };

  return (
    <Card title="Webhook endpoints">
      {error ? <p className="error">{error}</p> : null}
      {freshSecret ? (
        <div className="secret-reveal">
          <p>
            <strong>Copy this signing secret now.</strong> Use it to verify deliveries; it
            is shown once.
          </p>
          <code className="secret">{freshSecret}</code>
          <button type="button" onClick={() => setFreshSecret(null)}>
            I have copied it
          </button>
        </div>
      ) : null}
      <div className="create-row">
        <input
          placeholder="https://your-server.example/webhooks"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
        />
        <button type="button" onClick={() => void create()}>
          Add endpoint
        </button>
      </div>
      <Loaded state={state} empty={(d) => d.webhookEndpoints.length === 0}>
        {(data) => (
          <table className="table">
            <thead>
              <tr>
                <th>URL</th>
                <th>Events</th>
                <th>Secret</th>
                <th>Active</th>
              </tr>
            </thead>
            <tbody>
              {data.webhookEndpoints.map((e) => (
                <tr key={e.id}>
                  <td>
                    <code>{e.url}</code>
                  </td>
                  <td>{e.events.join(", ")}</td>
                  <td>
                    <code>…{e.secretLast4}</code>
                  </td>
                  <td>{e.isActive ? "Yes" : "No"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Loaded>
    </Card>
  );
}
