# PulsePay AI architecture

```
PulsePay feature  →  AIService  →  IAIProvider adapter  →  AWS Bedrock   (today)
                                                        →  PulseAssist   (later)
                                                        →  Gemini        (rollback)
```

Features import from `src/ai` and call `AIService`. They do not name a provider,
never see a model id, and never handle a provider exception. That is what makes
changing provider a configuration change.

## Layout

| Path | Role |
| --- | --- |
| `ai/AIService.ts` | The only entry point features use. Provider selection, redaction, degradation. |
| `ai/AIProviderFactory.ts` | Registry of adapters, one singleton each. |
| `ai/types/IAIProvider.ts` | The contract an adapter implements. |
| `ai/types/dtos.ts` | Provider-neutral request/response shapes. |
| `ai/types/errors.ts` | One error hierarchy, plus `classifyAIError`. |
| `ai/config/AIConfig.ts` | Everything environment-driven. |
| `ai/adapters/BedrockAdapter.ts` | AWS Bedrock, Converse API. |
| `ai/adapters/GeminiAdapter.ts` | Google Gemini, kept for rollback. |
| `ai/prompts/general.ts` | PulseAssist: product knowledge and behaviour. |
| `ai/prompts/fin.ts` | Fin: financial analysis, separate from the above. |
| `ai/finContext.ts` | The only code that decides what financial data leaves PulsePay. |
| `ai/health.ts` | Observed provider liveness. |
| `ai/redact.ts` | Outbound redaction guard. |

It mirrors `src/payment/` deliberately. An engineer who understands one
understands the other.

## The two assistants

**PulseAssist** (`task: "general"`) answers questions about PulsePay: features,
fees, limits, KYC, troubleshooting. It is told it cannot see the customer's money,
and it genuinely cannot — its context carries a first name and verification flags,
nothing financial.

**Fin** (`task: "fin"`) analyses the customer's own money: spending, categories,
budget, savings. It receives a prepared `FinancialContext` built by PulsePay from
the database. It cannot move money, change a limit or write to any record, and no
part of PulsePay interprets a model reply as an instruction.

Their prompts live in separate files so either can be tuned without touching the
other.

## Configuration

| Variable | Purpose | Default |
| --- | --- | --- |
| `AI_PROVIDER` | `bedrock` or `gemini` | `bedrock` if configured, else `gemini` |
| `AI_FALLBACK_PROVIDER` | Second provider, tried only if the first fails | unset (off) |
| `AI_REQUEST_TIMEOUT_MS` | Hard ceiling per model call | `30000` |
| `AI_BEDROCK_REGION` / `AWS_REGION` | Bedrock region | `us-east-1` |
| `AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` | Bedrock credentials. Omit where a task role or instance profile is available. | unset |
| `AWS_SESSION_TOKEN` | Only for temporary credentials | unset |
| `GENERAL_AI_MODEL` | Model for PulseAssist | provider default |
| `FIN_AI_MODEL` | Model for Fin | provider default |
| `BEDROCK_GENERAL_AI_MODEL` / `BEDROCK_FIN_AI_MODEL` | Override for Bedrock specifically | falls back to the generic pair |
| `GEMINI_GENERAL_AI_MODEL` / `GEMINI_FIN_AI_MODEL` | Override for Gemini specifically | falls back to the generic pair |
| `AWS_BEDROCK_MODEL_ID` | One id for both tasks, Bedrock only. Lowest precedence above the compiled defaults. | unset |
| `GENERAL_AI_MAX_TOKENS` / `FIN_AI_MAX_TOKENS` | Output ceilings | `800` / `2048` |
| `GEMINI_API_KEY` | Only needed while Gemini is the provider or the fallback | unset |

The provider-prefixed model variables exist because a model id is not portable.
During a transition both providers may be configured at once, and switching
`AI_PROVIDER` must not send `gemini-2.5-flash` to Bedrock.

### Defaults, and why they differ per task

| Task | Bedrock default | Reasoning |
| --- | --- | --- |
| `general` | `us.anthropic.claude-haiku-4-5-20251001-v1:0` | Answers from a knowledge base. Cheap and fast is the right trade. |
| `fin` | `us.anthropic.claude-sonnet-4-6` | Reasons over the customer's own transactions, where a weak model produces confident nonsense about their money. |

Both are overridable, so cost tuning never requires a deployment.

### The `us.` prefix is not optional

Anthropic models from Claude 4 onwards cannot be called on-demand by their bare
foundation id. `anthropic.claude-sonnet-4-6` raises a `ValidationException`;
`us.anthropic.claude-sonnet-4-6` works. The prefix selects a geo cross-region
inference profile, and it must match the deployment's region — `us.`, `eu.`,
`au.`, `jp.`, or `global.` for unrestricted routing. `classifyAIError` maps that
`ValidationException` to `MODEL_UNAVAILABLE`, so the symptom of getting this
wrong is a non-retryable model error rather than an auth failure.

### Model lifecycle is an expiry date

Bedrock retires models. A model moves Active → Legacy → EOL, and past EOL the
call fails outright. The defaults above replaced Claude 3.5 Haiku and 3.5 Sonnet,
which hit EOL on 19 Jun 2026 and 1 Mar 2026 — meaning the shipped defaults had
silently become dead ids. Haiku 4.5 states an EOL floor of 1 Oct 2026, so the
`general` default is the next one due for review. Check the model cards under
`docs.aws.amazon.com/bedrock/latest/userguide/model-cards-anthropic.html` rather
than assuming a working id stays working.

### One id for both tasks

`AWS_BEDROCK_MODEL_ID` sets both tasks at once, below the per-task variables in
precedence. It exists because that is the natural first assumption when wiring up
Bedrock, and a silently-ignored variable is worse than a coarse one. Prefer the
per-task pair: it is the difference between paying Sonnet rates for FAQ answers
and giving Fin a model strong enough for the customer's money.

## Why Converse and not InvokeModel

`InvokeModel` requires a different request and response body for every model
family — Anthropic messages, Titan `textGenerationConfig`, Llama prompt strings.
That would put the model family back into our code and make `FIN_AI_MODEL` a lie:
changing it would mean changing the adapter. `ConverseCommand` takes one shape and
normalises across families, so the model id can genuinely be configuration.

## Adding PulseAssist later

Nothing outside `src/ai/` changes.

1. Write `ai/adapters/PulseAssistAdapter.ts` implementing `IAIProvider`:
   `isConfigured`, `generateText`, `generateStructuredResponse`, `healthCheck`.
   Map its failures with `classifyAIError` so the existing degradation paths work.
2. Add `"pulseassist"` to `AIProviderName` and register it in `AIProviderFactory`.
3. Add its endpoint and credential getters to `AIConfig`, and a
   `DEFAULT_PULSEASSIST_MODELS` pair.
4. Deploy, then set `AI_PROVIDER=pulseassist`. Keep
   `AI_FALLBACK_PROVIDER=bedrock` during validation and remove it afterwards.

Fin, PulseAssist, the money analysis endpoints, the prompts, the UI and the
customer flows are untouched by that work.

## Failure behaviour

`AIService` does not throw. Every failure becomes a safe reply plus a machine
readable reason, and the real provider message goes to
`/api/admin/diag/provider-errors` and the server log.

| Failure | Customer sees |
| --- | --- |
| Bad credentials, throttling, timeout, unknown model, provider outage | PulseAssist: "temporarily unavailable, use live chat". Fin: **their real figures**, computed by PulsePay, with `degraded: true`. |
| Empty or malformed model output | Same as above. Classified separately so it is diagnosable. |
| No provider configured | Same as above. |

Fin degrading is worth stressing: the numbers come from our database, not the
model, so an outage costs the phrasing and not the answer.

## Data safety

- `fin/dataAccess.ts` is the only module that turns an authenticated user into
  financial data. Every accessor takes a `FinScope`, and a `FinScope` can only be
  built by `resolveFinScope(userId)` with a session-derived id — no accessor takes
  a user id, wallet id or any other selector, so there is no argument that could
  aim one at another customer's money. The module contains no INSERT, UPDATE or
  DELETE, and `finDataAccessSurface.test.ts` asserts it stays that way: Fin cannot
  move money because the capability is absent, not because a prompt forbids it.
  Column lists are explicit for the same reason the context type is structural —
  `select()` with no projection would admit whatever the table gains next.
- `finDataAccessIsolation.integration.test.ts` proves the isolation against a real
  database rather than asserting it: two customers are given full financial
  records, and every accessor is called with one scope and checked to return
  nothing belonging to the other — transactions, balance, vaults, Auto Fund, fees
  and recurring payments.
- Finding a payment by the words written on it — "the transfer I described as food
  stuff" — reads two columns, because the customer's text is stored twice.
  `transactions.note` is a sentence PulsePay composed around it;
  `bank_transfers.narration` is the text itself, written by a second code path that
  composes no ledger note at all. `searchTransactionNarration` and
  `searchTransferNarration` cover both, `transfersMissingFromLedger` reduces the
  second set to what the first missed so one payment is never listed twice, and
  `fin/counterparties.ts` attaches the recipient's name and bank to the result.
  The account number is not selected by either search: a name and a bank identify
  who was paid, and the number is the part that matters if it leaks.
- `fin/counterparties.ts` holds that join once, for both lists of transactions Fin
  reads. It used to be inline in the money-chat handler and applied to the recent
  ledger only, so search results had no counterparty at all and the bank could
  never be reported — a list enriched in one place and not the other is a bug you
  fix once per list, forever.
- `ai/finContext.ts` is the single decision point for what leaves PulsePay. It
  takes structurally typed input rather than database rows, so a schema change
  cannot silently widen it, and a test asserts each transaction carries exactly
  `type`, `amount`, `direction`, `note`, `status`, `date`.
- The figures in the prompt are computed in Node and SQL, never by the model:
  fee totals (`fin/fees.ts`), Vault progress and Auto Fund cadence
  (`fin/vaultContext.ts`), subscription state (`fin/subscriptionContext.ts`) and
  balance reconciliation (`fin/balanceChange.ts`). Where a figure cannot be
  established the context says so explicitly — an unlinked fee charge, a cadence
  the columns do not determine, an unexplained remainder in a balance change —
  and the prompt turns each of those into an admission rather than a guess.
- `AIService` redacts every outbound prompt centrally: card numbers, account
  numbers, BVNs, NINs, PINs, CVVs and bearer tokens. Amounts, dates, percentages
  and last-four digits survive, because Fin is useless without them.
- Redaction firing is logged as a warning — it means something upstream put
  sensitive data where it should not be.
- No provider credential is ever sent to the browser. All model calls are
  server-side; the frontend only calls PulsePay endpoints.
- The model cannot mutate financial state. Its output is text, rendered as text.

## Read access versus action authority

Fin's read access is broad and its authority to change anything is nil, and the
gap is deliberate. It can read the customer's balance, ledger, fees, Vaults, Auto
Fund schedules, subscriptions and spending summaries. It cannot send or withdraw
money, pay a bill, create or break a Vault, change an Auto Fund amount or cadence,
start or stop a subscription, or touch a PIN or any security setting — there is no
write path in `fin/dataAccess.ts` to do it with.

The three proposed actions (`fin/actions.ts`) are the one exception and they are
not the model's: they are parsed from the **customer's** message server-side,
returned to the client as buttons, and executed only when the customer taps one.
The model is told they exist and forbidden from claiming they happened. Money
movement is refused outright via `MONEY_MOVEMENT_REFUSAL`, and the prompt's
`## READING IS NOT ACTING` block forbids Fin from claiming a change was made,
describing a confirmation step as a formality, or asking for a PIN, a one-time
code, a card number or an account number.
