/**
 * The developer surface: API keys and webhook endpoints.
 *
 * Both share one hard rule — a secret is shown ONCE, at creation. There is no "reveal"
 * button anywhere, because the backend stores only a hash and cannot return it; the UI
 * reflects that truth rather than implying a secret can be fetched again.
 *
 * THE SECRET IS NEVER A TOAST. A toast disappears and cannot be recovered, so a value the
 * user must copy exactly stays inline, in a panel they dismiss deliberately, with a copy
 * button and an explicit acknowledgement. Toasts are used only for outcomes that need no
 * further action ("Key revoked").
 *
 * REVOKING IS IRREVERSIBLE, so it goes through a confirmation that names the specific key and
 * puts the verb on the button. The destructive action is not autofocused.
 */
import { useState } from "react";
import { Check, Copy, KeyRound, Plus, Webhook } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CellCode,
  type Column,
  ConfirmDialog,
  Notice,
  Table,
  TextField,
  useToast,
} from "@workspace/collect-ui";
import { ApiError, newIdempotencyKey } from "../lib/api.js";
import { client } from "../lib/client.js";
import { useApi } from "../lib/useApi.js";
import { Loaded } from "../ui.js";
import { PageHeader } from "./shared.js";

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
    <div className="pp-stack">
      <PageHeader
        title="API keys & webhooks"
        lede="Credentials for your server integration, and where we send events."
      />
      <ApiKeys />
      <WebhookEndpoints />
    </div>
  );
}

/**
 * A secret shown exactly once.
 *
 * Rendered inline and dismissed deliberately. `readOnly` rather than disabled so the value
 * can still be selected and copied by keyboard, and `spellCheck={false}` so a browser does
 * not decorate it.
 */
function SecretPanel({
  title,
  secret,
  hint,
  onDismiss,
}: {
  readonly title: string;
  readonly secret: string;
  readonly hint: string;
  readonly onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      // Reverts so the button does not permanently claim success from one earlier click.
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard access can be refused. The value is visible and selectable regardless,
      // so this is not an error worth interrupting anyone over.
      setCopied(false);
    }
  };

  return (
    <div className="secret-panel">
      <p className="secret-panel__title">{title}</p>
      <p className="secret-panel__hint">{hint}</p>
      <div className="secret-panel__value">
        <input
          className="secret-panel__input pp-num"
          value={secret}
          readOnly
          spellCheck={false}
          aria-label="Secret value, shown once"
          onFocus={(event) => event.currentTarget.select()}
        />
        <Button
          variant="secondary"
          size="sm"
          onClick={() => void copy()}
          leadingIcon={copied ? <Check size={14} /> : <Copy size={14} />}
        >
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <Button variant="ghost" size="sm" onClick={onDismiss}>
        I have stored it safely
      </Button>
    </div>
  );
}

function ApiKeys() {
  const state = useApi<ApiKeysResponse>(() => client.get("/v1/api_keys"), []);
  const { show } = useToast();
  const [label, setLabel] = useState("");
  const [creating, setCreating] = useState(false);
  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<ApiKey | null>(null);
  const [revoking, setRevoking] = useState(false);

  const create = async () => {
    setCreating(true);
    try {
      const response = await client.post<{ secret: string }>(
        "/v1/api_keys",
        { label: label.trim() || "Untitled key", scopes: ["payments:read", "payments:write"] },
        { idempotencyKey: newIdempotencyKey() },
      );
      setFreshSecret(response.secret);
      setLabel("");
      state.reload();
    } catch (error) {
      show("error", error instanceof ApiError ? error.message : "Could not create the key.");
    } finally {
      setCreating(false);
    }
  };

  const revoke = async () => {
    if (!pendingRevoke) return;
    setRevoking(true);
    try {
      await client.delete(`/v1/api_keys/${pendingRevoke.id}`);
      show("success", "The key was revoked and stops working immediately.");
      setPendingRevoke(null);
      state.reload();
    } catch (error) {
      show("error", error instanceof ApiError ? error.message : "Could not revoke the key.");
    } finally {
      setRevoking(false);
    }
  };

  const columns: readonly Column<ApiKey>[] = [
    {
      key: "label",
      header: "Label",
      cell: (row) => <span className="cell-strong">{row.label ?? "Untitled key"}</span>,
    },
    {
      key: "secret",
      header: "Key",
      cell: (row) => <CellCode>…{row.last4}</CellCode>,
    },
    {
      key: "scopes",
      header: "Scopes",
      hideOnMobile: true,
      cell: (row) => (
        <span className="scope-list">
          {row.scopes.map((scope) => (
            <Badge key={scope} tone="neutral">
              {scope}
            </Badge>
          ))}
        </span>
      ),
    },
    {
      key: "actions",
      header: "",
      align: "end",
      cell: (row) =>
        row.revokedAt ? (
          <Badge tone="neutral">Revoked</Badge>
        ) : (
          <Button variant="ghost" size="sm" onClick={() => setPendingRevoke(row)}>
            Revoke
          </Button>
        ),
    },
  ];

  return (
    <Card
      title="API keys"
      description="Secret keys for server-to-server calls. Manageable only by a signed-in user, never by a key."
      pad="flush"
    >
      <div className="card-section">
        {freshSecret ? (
          <SecretPanel
            title="Copy this secret now"
            hint="It is shown once and cannot be retrieved again. If you lose it, revoke the key and create another."
            secret={freshSecret}
            onDismiss={() => setFreshSecret(null)}
          />
        ) : null}

        <form
          className="create-row"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <TextField
            label="New key label"
            hint="A name you will recognise later, e.g. “Checkout server”."
            placeholder="Checkout server"
            value={label}
            onChange={(event) => setLabel(event.target.value)}
            className="create-row__field"
          />
          <Button type="submit" loading={creating} leadingIcon={<Plus size={15} />}>
            Create key
          </Button>
        </form>
      </div>

      <Loaded
        state={state}
        skeleton="table"
        skeletonColumns={4}
        empty={(data) => data.apiKeys.length === 0}
        emptyTitle="No API keys yet"
        emptyDescription="Create a key to call the Collection API from your server."
      >
        {(data) => (
          <Table
            caption="Your API keys"
            columns={columns}
            rows={data.apiKeys}
            rowKey={(row) => row.id}
            rowMuted={(row) => row.revokedAt !== null}
          />
        )}
      </Loaded>

      <ConfirmDialog
        open={pendingRevoke !== null}
        onCancel={() => setPendingRevoke(null)}
        onConfirm={() => void revoke()}
        title="Revoke this key?"
        // Names the specific key. "Are you sure?" gives the user nothing to check against.
        body={
          <>
            The key <strong>{pendingRevoke?.label ?? "Untitled key"}</strong> (ending{" "}
            <code>{pendingRevoke?.last4}</code>) will stop working on its very next request.
            This cannot be undone.
          </>
        }
        confirmLabel="Revoke key"
        destructive
        busy={revoking}
      />
    </Card>
  );
}

function WebhookEndpoints() {
  const state = useApi<EndpointsResponse>(() => client.get("/v1/webhook_endpoints"), []);
  const { show } = useToast();
  const [url, setUrl] = useState("");
  const [creating, setCreating] = useState(false);
  const [freshSecret, setFreshSecret] = useState<string | null>(null);
  const [urlError, setUrlError] = useState<string | null>(null);

  const create = async () => {
    setUrlError(null);
    if (!url.trim()) {
      setUrlError("Enter the HTTPS URL we should send events to.");
      return;
    }
    setCreating(true);
    try {
      const response = await client.post<{ signingSecret: string }>(
        "/v1/webhook_endpoints",
        { url: url.trim() },
        { idempotencyKey: newIdempotencyKey() },
      );
      setFreshSecret(response.signingSecret);
      setUrl("");
      state.reload();
    } catch (error) {
      // A rejected URL is a field-level problem, so it goes on the field rather than into a
      // toast the user cannot refer back to while fixing it.
      if (error instanceof ApiError && error.code === "validation_error") {
        setUrlError(error.message);
      } else {
        show("error", error instanceof ApiError ? error.message : "Could not add the endpoint.");
      }
    } finally {
      setCreating(false);
    }
  };

  const columns: readonly Column<WebhookEndpoint>[] = [
    {
      key: "url",
      header: "Endpoint",
      cell: (row) => <CellCode>{row.url}</CellCode>,
    },
    {
      key: "events",
      header: "Events",
      hideOnMobile: true,
      cell: (row) => (
        <span className="scope-list">
          {row.events.map((event) => (
            <Badge key={event} tone="neutral">
              {event}
            </Badge>
          ))}
        </span>
      ),
    },
    {
      key: "secret",
      header: "Signing secret",
      hideOnMobile: true,
      cell: (row) => <CellCode>…{row.secretLast4}</CellCode>,
    },
    {
      key: "state",
      header: "State",
      cell: (row) => (
        <Badge tone={row.isActive ? "success" : "neutral"} dot>
          {row.isActive ? "Active" : "Disabled"}
        </Badge>
      ),
    },
  ];

  return (
    <Card
      title="Webhook endpoints"
      description="Where we deliver events. Every delivery is signed so you can verify it came from us."
      pad="flush"
    >
      <div className="card-section">
        {freshSecret ? (
          <SecretPanel
            title="Copy this signing secret now"
            hint="Use it to verify the signature on every delivery. It is shown once; if you lose it, rotate the secret."
            secret={freshSecret}
            onDismiss={() => setFreshSecret(null)}
          />
        ) : null}

        <form
          className="create-row"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <TextField
            label="Endpoint URL"
            hint="Must be HTTPS and publicly reachable. Internal and private addresses are refused."
            placeholder="https://your-server.example/webhooks"
            type="url"
            value={url}
            error={urlError}
            onChange={(event) => setUrl(event.target.value)}
            className="create-row__field"
          />
          <Button type="submit" loading={creating} leadingIcon={<Webhook size={15} />}>
            Add endpoint
          </Button>
        </form>
      </div>

      <Loaded
        state={state}
        skeleton="table"
        skeletonColumns={4}
        empty={(data) => data.webhookEndpoints.length === 0}
        emptyTitle="No endpoints yet"
        emptyDescription="Add an endpoint to receive payment events as they happen."
      >
        {(data) => (
          <Table
            caption="Your webhook endpoints"
            columns={columns}
            rows={data.webhookEndpoints}
            rowKey={(row) => row.id}
            rowMuted={(row) => !row.isActive}
          />
        )}
      </Loaded>

      <div className="card-section card-section--top-border">
        <Notice tone="info" icon={<KeyRound size={15} />}>
          A disabled endpoint stops receiving events but keeps its delivery history. We disable
          an endpoint automatically after repeated failures.
        </Notice>
      </div>
    </Card>
  );
}
