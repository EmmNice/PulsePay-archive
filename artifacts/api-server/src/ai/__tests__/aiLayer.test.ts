import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

import { aiConfig } from "../config/AIConfig.js";
import { AIProviderFactory } from "../AIProviderFactory.js";
import { AIService } from "../AIService.js";
import { buildFinancialContext } from "../finContext.js";
import { redactForModel } from "../redact.js";
import { parseJsonPayload } from "../adapters/BedrockAdapter.js";
import {
  AIAuthenticationError,
  AIRateLimitError,
  AITimeoutError,
  AIModelUnavailableError,
  classifyAIError,
} from "../types/errors.js";
import type { AIHealth, AIStructuredResponse, AITextRequest, AITextResponse } from "../types/dtos.js";
import type { IAIProvider } from "../types/IAIProvider.js";

/** Records what it was asked and answers however the test tells it to. */
class StubProvider implements IAIProvider {
  readonly providerName = "bedrock" as const;
  lastRequest: AITextRequest | null = null;
  calls = 0;

  constructor(
    private readonly behaviour: { reply?: string; throws?: Error; configured?: boolean } = {},
  ) {}

  isConfigured(): boolean {
    return this.behaviour.configured !== false;
  }

  async generateText(request: AITextRequest): Promise<AITextResponse> {
    this.calls++;
    this.lastRequest = request;
    if (this.behaviour.throws) throw this.behaviour.throws;
    return {
      text: this.behaviour.reply ?? "stub reply",
      provider: "bedrock",
      model: "stub-model",
    };
  }

  async generateStructuredResponse<T>(): Promise<AIStructuredResponse<T>> {
    throw new Error("not used in these tests");
  }

  async healthCheck(): Promise<AIHealth> {
    return {
      provider: "bedrock",
      configured: this.isConfigured(),
      reachable: this.isConfigured(),
      models: { general: "stub-model", fin: "stub-model" },
      lastFailureAt: null,
      lastFailureMessage: null,
      lastFailureCode: null,
    };
  }
}

const ENV_KEYS = [
  "AI_PROVIDER",
  "AI_FALLBACK_PROVIDER",
  "GENERAL_AI_MODEL",
  "FIN_AI_MODEL",
  "BEDROCK_GENERAL_AI_MODEL",
  "BEDROCK_FIN_AI_MODEL",
  "AWS_BEDROCK_MODEL_ID",
  "GEMINI_GENERAL_AI_MODEL",
  "AI_BEDROCK_REGION",
  "AWS_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AI_BEDROCK_ACCESS_KEY_ID",
  "AI_BEDROCK_SECRET_ACCESS_KEY",
  "AWS_ACCESS_KEY",
  "AWS_SECRET_KEY",
  "AWS_PROFILE",
  "GEMINI_API_KEY",
  "AI_REQUEST_TIMEOUT_MS",
];

let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
  AIProviderFactory.reset();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  AIProviderFactory.reset();
  vi.restoreAllMocks();
});

/**
 * Provider selection and model routing.
 *
 * The whole point of the layer is that these are configuration decisions. If a
 * model id or provider can only be changed in code, the abstraction is decorative.
 */
describe("aiConfig", () => {
  it("honours an explicit AI_PROVIDER", () => {
    process.env.AI_PROVIDER = "gemini";
    expect(aiConfig.provider).toBe("gemini");
  });

  it("prefers Bedrock when both are configured and neither is named", () => {
    process.env.AWS_REGION = "eu-west-1";
    process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    process.env.GEMINI_API_KEY = "gk";
    expect(aiConfig.provider).toBe("bedrock");
  });

  it("falls back to Gemini when only Gemini is configured", () => {
    process.env.GEMINI_API_KEY = "gk";
    expect(aiConfig.provider).toBe("gemini");
  });

  it("routes general and Fin to different models", () => {
    process.env.AI_PROVIDER = "bedrock";
    process.env.GENERAL_AI_MODEL = "cheap-model";
    process.env.FIN_AI_MODEL = "reasoning-model";
    expect(aiConfig.modelFor("general")).toBe("cheap-model");
    expect(aiConfig.modelFor("fin")).toBe("reasoning-model");
  });

  it("prefers a provider-specific model id over the generic one", () => {
    // Matters during the transition, when both providers are configured at once
    // and a Gemini model id must not be sent to Bedrock.
    process.env.AI_PROVIDER = "bedrock";
    process.env.FIN_AI_MODEL = "generic";
    process.env.BEDROCK_FIN_AI_MODEL = "bedrock-specific";
    expect(aiConfig.modelFor("fin")).toBe("bedrock-specific");
    expect(aiConfig.modelFor("fin", "gemini")).toBe("generic");
  });

  it("ships a working default for each task so a missing variable is not an outage", () => {
    process.env.AI_PROVIDER = "bedrock";
    expect(aiConfig.modelFor("general")).toMatch(/\S/);
    expect(aiConfig.modelFor("fin")).toMatch(/\S/);
  });

  it("defaults to geo-prefixed Bedrock ids, because bare foundation ids are rejected on-demand", () => {
    // Claude 4+ ids raise ValidationException without a us./eu./apac. prefix,
    // which surfaces as MODEL_UNAVAILABLE rather than anything that names the
    // real cause. A bare default would break every deployment that sets only
    // credentials.
    process.env.AI_PROVIDER = "bedrock";
    expect(aiConfig.modelFor("general")).toMatch(/^(us|eu|au|jp|global)\./);
    expect(aiConfig.modelFor("fin")).toMatch(/^(us|eu|au|jp|global)\./);
  });

  it("accepts AWS_BEDROCK_MODEL_ID as one id for both tasks", () => {
    // The obvious first assumption when wiring up Bedrock. Honoured rather than
    // silently ignored.
    process.env.AI_PROVIDER = "bedrock";
    process.env.AWS_BEDROCK_MODEL_ID = "us.anthropic.claude-sonnet-4-6";
    expect(aiConfig.modelFor("general")).toBe("us.anthropic.claude-sonnet-4-6");
    expect(aiConfig.modelFor("fin")).toBe("us.anthropic.claude-sonnet-4-6");
  });

  it("lets per-task variables win over the single-id variable", () => {
    process.env.AI_PROVIDER = "bedrock";
    process.env.AWS_BEDROCK_MODEL_ID = "us.anthropic.claude-sonnet-4-6";
    process.env.BEDROCK_GENERAL_AI_MODEL = "us.anthropic.claude-haiku-4-5-20251001-v1:0";
    expect(aiConfig.modelFor("general")).toBe("us.anthropic.claude-haiku-4-5-20251001-v1:0");
    expect(aiConfig.modelFor("fin")).toBe("us.anthropic.claude-sonnet-4-6");
  });

  it("does not apply the Bedrock single-id variable to Gemini", () => {
    // AWS_BEDROCK_MODEL_ID is vendor-named; leaking it into the Gemini adapter
    // would send an Anthropic id to Google.
    process.env.AWS_BEDROCK_MODEL_ID = "us.anthropic.claude-sonnet-4-6";
    expect(aiConfig.modelFor("fin", "gemini")).toBe("gemini-2.5-flash");
  });

  it("trims pasted values", () => {
    process.env.FIN_AI_MODEL = "  spaced-model  ";
    expect(aiConfig.modelFor("fin", "bedrock")).toBe("spaced-model");
  });

  it("ignores a fallback identical to the active provider", () => {
    process.env.AI_PROVIDER = "gemini";
    process.env.AI_FALLBACK_PROVIDER = "gemini";
    expect(aiConfig.fallbackProvider).toBeNull();
  });

  it("treats an ambient AWS role as configured, with no static keys", () => {
    process.env.AWS_REGION = "us-east-1";
    process.env.AWS_PROFILE = "pulsepay";
    expect(aiConfig.bedrock.configured).toBe(true);
    expect(aiConfig.bedrock.credentialSource).toBe("ambient-role");
    delete process.env.AWS_PROFILE;
  });
});

describe("AIService.askGeneralAssistant", () => {
  it("passes the system prompt separately from the customer's message", async () => {
    // Concatenating them is what the previous implementation did; it puts the
    // customer's text in the same block as the rules meant to constrain it.
    const stub = new StubProvider({ reply: "Transfers to other banks cost ₦10." });
    process.env.AI_PROVIDER = "bedrock";
    AIProviderFactory.override("bedrock", stub);

    const result = await AIService.askGeneralAssistant({ message: "What are transfer fees?" });

    expect(result.degraded).toBe(false);
    expect(result.reply).toContain("₦10");
    // The assistant identifies as PulsePay Support. PulseAssist is the engine name and
    // is deliberately forbidden in replies — see the prompt.
    expect(stub.lastRequest?.systemPrompt).toContain("PulsePay Support");
    expect(stub.lastRequest?.messages).toEqual([
      { role: "user", text: "What are transfer fees?" },
    ]);
    expect(stub.lastRequest?.task).toBe("general");
  });

  it("returns a safe reply instead of throwing when the provider fails", async () => {
    process.env.AI_PROVIDER = "bedrock";
    AIProviderFactory.override(
      "bedrock",
      new StubProvider({ throws: new AIRateLimitError("bedrock", "Throttled") }),
    );

    const result = await AIService.askGeneralAssistant({ message: "hello" });

    expect(result.degraded).toBe(true);
    expect(result.reason).toBe("RATE_LIMITED");
    expect(result.reply).not.toMatch(/throttl/i);
    // The fallback names the escalation button that sits directly beneath this message.
    expect(result.reply).toMatch(/talk to a human/i);
    // It must NOT say "live chat". This assertion used to require that wording, which was
    // wrong: the customer reading the fallback IS in the live chat. Pointing them at it is a
    // dead end handed over at the exact moment the assistant has already failed them.
    expect(result.reply).not.toMatch(/live chat/i);
  });

  it("does not put balances or transactions in the general assistant's context", async () => {
    const stub = new StubProvider();
    process.env.AI_PROVIDER = "bedrock";
    AIProviderFactory.override("bedrock", stub);

    await AIService.askGeneralAssistant({
      message: "how do I upgrade?",
      context: { firstName: "Ada", kycTier: 1, bvnVerified: true, ninVerified: false },
    });

    const prompt = stub.lastRequest!.systemPrompt;
    expect(prompt).toContain("Ada");
    expect(prompt).toContain("Tier 1");
    expect(prompt).not.toMatch(/balance:\s*[\d₦]/i);
  });
});

describe("AIService.analyzeFinancialData", () => {
  const context = buildFinancialContext({
    balance: 2500,
    periodLabel: "Last 30 days",
    transactions: [
      { amount: 2000, type: "electricity", direction: "DEBIT", status: "completed", createdAt: new Date("2026-08-01") },
      { amount: 4585, type: "topup", direction: "CREDIT", status: "completed", createdAt: new Date("2026-08-02") },
    ],
  });

  it("sends the prepared figures and routes to the Fin task", async () => {
    const stub = new StubProvider({ reply: "You spent ₦2,000 on electricity." });
    process.env.AI_PROVIDER = "bedrock";
    AIProviderFactory.override("bedrock", stub);

    const result = await AIService.analyzeFinancialData({
      message: "where did my money go?",
      context,
    });

    expect(result.degraded).toBe(false);
    expect(stub.lastRequest?.task).toBe("fin");
    // "Electricity", not `electricity`: the prompt now carries the sayable label, and the
    // rule immediately below it forbids Fin from ever printing the underscored key.
    expect(stub.lastRequest?.systemPrompt).toContain("Electricity");
    expect(stub.lastRequest?.systemPrompt).toContain("2,500.00");
  });

  it("answers with the customer's real figures when no model is reachable", async () => {
    // The numbers are computed by PulsePay, so a model outage costs the phrasing,
    // not the answer.
    process.env.AI_PROVIDER = "bedrock";
    AIProviderFactory.override(
      "bedrock",
      new StubProvider({ throws: new AIModelUnavailableError("bedrock", "no such model") }),
    );

    const result = await AIService.analyzeFinancialData({ message: "summarise", context });

    expect(result.degraded).toBe(true);
    expect(result.reason).toBe("MODEL_UNAVAILABLE");
    expect(result.reply).toContain("2,500.00");
    // The degraded reply is this same block shown verbatim to the customer, which is
    // exactly why it may not contain a schema name.
    expect(result.reply).toContain("Electricity");
    expect(result.reply).not.toContain("utility_convenience_fee");
    expect(result.reply).not.toMatch(/no such model/);
  });

  it("tries the fallback provider only when one is configured", async () => {
    const failing = new StubProvider({ throws: new AITimeoutError("bedrock", "timed out") });
    const rescuing = new StubProvider({ reply: "from the fallback" });
    process.env.AI_PROVIDER = "bedrock";
    process.env.AI_FALLBACK_PROVIDER = "gemini";
    process.env.GEMINI_API_KEY = "gk";
    AIProviderFactory.override("bedrock", failing);
    AIProviderFactory.override("gemini", rescuing as unknown as IAIProvider);

    const result = await AIService.analyzeFinancialData({ message: "hi", context });

    expect(result.degraded).toBe(false);
    expect(result.reply).toBe("from the fallback");
    expect(failing.calls).toBe(1);
    expect(rescuing.calls).toBe(1);
  });

  it("does not silently use another provider when no fallback is configured", async () => {
    const failing = new StubProvider({ throws: new AITimeoutError("bedrock", "timed out") });
    const unused = new StubProvider({ reply: "should not be used" });
    process.env.AI_PROVIDER = "bedrock";
    process.env.GEMINI_API_KEY = "gk";
    AIProviderFactory.override("bedrock", failing);
    AIProviderFactory.override("gemini", unused as unknown as IAIProvider);

    const result = await AIService.analyzeFinancialData({ message: "hi", context });

    expect(result.degraded).toBe(true);
    expect(unused.calls).toBe(0);
  });

  it("keeps only the last few history turns", async () => {
    /*
     * The bound grew from 6 to 12 when Fin conversations began persisting across
     * sessions. Six was too short once a thread survived a refresh: a follow-up
     * like "and last month?" several exchanges later had nothing to bind to. Still
     * bounded, because the financial context block is already substantial and an
     * unbounded thread would push it out of the window.
     */
    const stub = new StubProvider();
    process.env.AI_PROVIDER = "bedrock";
    AIProviderFactory.override("bedrock", stub);

    await AIService.analyzeFinancialData({
      message: "and now?",
      context,
      history: Array.from({ length: 20 }, (_, i) => ({ role: "user" as const, text: `turn ${i}` })),
    });

    // 12 history turns plus the new message.
    expect(stub.lastRequest!.messages.length).toBe(13);
    expect(stub.lastRequest!.messages.at(-1)!.text).toBe("and now?");
  });
});

/**
 * Redaction.
 *
 * The prompt builders only assemble named non-sensitive fields, but transaction
 * notes and chat messages are customer-authored free text. A customer who types
 * their card number into a note must not have it forwarded to a third-party model.
 */
describe("redactForModel", () => {
  it("removes a card number but keeps the last four", () => {
    const { text, redactions } = redactForModel("my card 4111111111111111 was charged");
    expect(text).not.toContain("4111111111111111");
    expect(text).toContain("1111");
    expect(redactions).toContain("16-digit-number");
  });

  it("removes spaced and hyphenated card numbers", () => {
    expect(redactForModel("4111 1111 1111 1111").text).not.toMatch(/4111 1111/);
    expect(redactForModel("5399-8342-1234-5678").text).not.toMatch(/5399-8342/);
  });

  it("removes a BVN", () => {
    const { text } = redactForModel("my bvn is 22345678901");
    expect(text).not.toContain("22345678901");
  });

  it("keeps the numbers Fin needs", () => {
    const { text } = redactForModel("I spent 2500.00 on 2026-08-14, that is 15% of my budget");
    expect(text).toContain("2500.00");
    expect(text).toContain("2026-08-14");
    expect(text).toContain("15%");
  });

  it("removes PINs, CVVs and tokens named in text", () => {
    const { text } = redactForModel('pin: 1234, cvv=999, token: "abc123def456"');
    expect(text).not.toMatch(/1234/);
    expect(text).not.toMatch(/999/);
    expect(text).not.toContain("abc123def456");
  });

  it("removes bearer tokens", () => {
    const { text } = redactForModel("Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc.def");
    expect(text).not.toContain("eyJhbGciOiJIUzI1NiJ9");
  });

  it("redacts a card number typed into a transaction note before it reaches the model", async () => {
    const stub = new StubProvider();
    process.env.AI_PROVIDER = "bedrock";
    AIProviderFactory.override("bedrock", stub);

    const ctx = buildFinancialContext({
      balance: 100,
      periodLabel: "Last 30 days",
      transactions: [
        {
          amount: 50,
          type: "transfer",
          direction: "DEBIT",
          note: "paid with 4111111111111111",
          status: "completed",
          createdAt: new Date("2026-08-10"),
        },
      ],
    });

    await AIService.analyzeFinancialData({ message: "what did I pay?", context: ctx });

    expect(stub.lastRequest!.systemPrompt).not.toContain("4111111111111111");
  });
});

describe("buildFinancialContext", () => {
  it("excludes internal movements from income and expenses", () => {
    // Funding a card from the wallet is not spending — the money is still theirs.
    const ctx = buildFinancialContext({
      balance: 1000,
      periodLabel: "Last 30 days",
      transactions: [
        { amount: 500, type: "card_funding", direction: "DEBIT", status: "completed" },
        { amount: 200, type: "electricity", direction: "DEBIT", status: "completed" },
      ],
    });
    expect(ctx.totalExpenses).toBe(200);
    // `label` is the sayable name and `count` is how many transactions made up the total.
    // Both were added when categorisation moved into fin/categorise.ts: the breakdown used
    // to print the raw `transactions.type`, which is how `utility_convenience_fee` reached
    // a customer as though it were a word.
    expect(ctx.spendingByCategory).toEqual([
      { category: "electricity", label: "Electricity", total: 200, count: 1 },
    ]);
  });

  it("sorts spending by size", () => {
    const ctx = buildFinancialContext({
      balance: 0,
      periodLabel: "p",
      transactions: [
        { amount: 100, type: "airtime", direction: "DEBIT", status: "completed" },
        { amount: 900, type: "electricity", direction: "DEBIT", status: "completed" },
      ],
    });
    expect(ctx.spendingByCategory[0].category).toBe("electricity");
  });

  it("treats credit direction and credit types as income", () => {
    const ctx = buildFinancialContext({
      balance: 0,
      periodLabel: "p",
      transactions: [
        { amount: 100, type: "whatever", direction: "CREDIT", status: "completed" },
        { amount: 50, type: "topup", direction: null, status: "completed" },
      ],
    });
    expect(ctx.totalIncome).toBe(150);
    expect(ctx.totalExpenses).toBe(0);
  });

  it("counts nothing for a row whose outcome is not recorded", () => {
    /*
     * The two fixtures above used to carry no `status` at all, and were counted anyway,
     * because the settled-status check lived in the SQL of the one route that calls this.
     * The totals now apply it themselves (`netMoneyFlow`), which is deliberate: this
     * function is shared with `/api/money/summary`, and a total that depends on its caller
     * having filtered correctly is a total that will eventually be wrong for one of them.
     *
     * A row with no status is NOT settled. An unknown outcome must never be reported as
     * money spent — that is the same rule `isSettled` has always stated, now enforced where
     * the arithmetic happens rather than upstream of it.
     */
    const ctx = buildFinancialContext({
      balance: 0,
      periodLabel: "p",
      transactions: [{ amount: 900, type: "electricity", direction: "DEBIT" }],
    });
    expect(ctx.totalExpenses).toBe(0);
    expect(ctx.spendingByCategory).toEqual([]);
  });

  it("caps a long note rather than sending it whole", () => {
    const ctx = buildFinancialContext({
      balance: 0,
      periodLabel: "p",
      transactions: [{ amount: 10, type: "transfer", note: "x".repeat(500) }],
    });
    expect(ctx.recentTransactions[0].note.length).toBeLessThanOrEqual(121);
  });

  it("carries no field beyond the documented shape", () => {
    // A schema change must not widen what reaches the model by accident.
    const ctx = buildFinancialContext({
      balance: 10,
      periodLabel: "p",
      transactions: [
        {
          amount: 10,
          type: "transfer",
          status: "completed",
          createdAt: new Date("2026-08-10"),
          // Fields a real row carries that must never be forwarded.
          ...({ recipientAccountNumber: "0123456789", pinHash: "$2b$10$abcdef" } as any),
        },
      ],
    });
    /*
     * `counterparty` was added deliberately, and this list is the gate it had to pass.
     *
     * It exists because Fin was asked "Who did I sent to?" and answered "no recipient
     * name is stored against that transaction" — untrue; the name was in
     * `bank_transfers` and simply had no field to travel in.
     *
     * What it may hold is a display NAME, optionally with the institution — both of
     * which the customer already reads on their own receipt and statement. It may never
     * hold the counterparty's account number, phone, email, id or balance.
     * `sanitiseCounterparty` enforces that mechanically; the two assertions below prove
     * this test still catches a widening rather than just having been updated to agree
     * with the code.
     */
    expect(Object.keys(ctx.recentTransactions[0]).sort()).toEqual(
      ["amount", "counterparty", "date", "direction", "label", "note", "status", "type"],
    );
    // The row above carries recipientAccountNumber and pinHash. Neither may appear
    // anywhere in the serialised context, under any key.
    expect(JSON.stringify(ctx)).not.toContain("0123456789");
    expect(JSON.stringify(ctx)).not.toContain("$2b$10$");
  });

  it("does not turn an account number on the row into a counterparty", () => {
    /*
     * The adjacent failure mode to the one above: not a stray key, but a legitimate key
     * carrying an illegitimate value. If a future caller passes the whole row through as
     * the counterparty label, the sanitiser must still refuse the digits.
     */
    const ctx = buildFinancialContext({
      balance: 10,
      periodLabel: "p",
      transactions: [
        {
          amount: 10,
          type: "transfer",
          status: "completed",
          createdAt: new Date("2026-08-10"),
          counterparty: "MICHAEL LINUS 1100090640",
        } as any,
      ],
    });
    expect(ctx.recentTransactions[0].counterparty).toBe("MICHAEL LINUS");
    expect(JSON.stringify(ctx)).not.toContain("1100090640");
    expect(JSON.stringify(ctx)).not.toContain("0123456789");
    expect(JSON.stringify(ctx)).not.toContain("pinHash");
  });
});

describe("classifyAIError", () => {
  it("maps AWS service exception names", () => {
    expect(classifyAIError("bedrock", { name: "ThrottlingException", message: "slow down" }))
      .toBeInstanceOf(AIRateLimitError);
    expect(classifyAIError("bedrock", { name: "AccessDeniedException", message: "denied" }))
      .toBeInstanceOf(AIAuthenticationError);
    expect(classifyAIError("bedrock", { name: "ResourceNotFoundException", message: "no model" }))
      .toBeInstanceOf(AIModelUnavailableError);
  });

  it("maps an invalid API key regardless of provider", () => {
    const err = classifyAIError("gemini", { message: "API key not valid. Please pass a valid API key." });
    expect(err).toBeInstanceOf(AIAuthenticationError);
    expect(err.retryable).toBe(false);
  });

  it("marks transient classes retryable and configuration faults not", () => {
    expect(classifyAIError("bedrock", { name: "TimeoutError", message: "t" }).retryable).toBe(true);
    expect(classifyAIError("bedrock", { name: "ValidationException", message: "bad model" }).retryable)
      .toBe(false);
  });

  it("passes an already-classified error through unchanged", () => {
    const original = new AITimeoutError("bedrock", "t");
    expect(classifyAIError("bedrock", original)).toBe(original);
  });
});

describe("parseJsonPayload", () => {
  it("parses plain JSON", () => {
    expect(parseJsonPayload('{"a":1}')).toEqual({ a: 1 });
  });

  it("parses JSON wrapped in a code fence or prose", () => {
    expect(parseJsonPayload('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonPayload('Here you go: {"a":1} — hope that helps')).toEqual({ a: 1 });
  });

  it("returns null rather than guessing at unparseable output", () => {
    expect(parseJsonPayload("I cannot answer that")).toBeNull();
  });
});


/**
 * Bedrock credential resolution, and the near-miss that took PulseAssist down.
 *
 * These are regression tests for a real production outage, not hypotheticals. The
 * live deployment had `AI_BEDROCK_REGION`, `AI_PROVIDER`, both Bedrock model ids and
 * `AWS_SECRET_ACCESS_KEY` all set correctly — and `AWS_ACCESS_KEY` instead of
 * `AWS_ACCESS_KEY_ID`. The pair never completed, Bedrock reported itself
 * unconfigured, and every AI reply fell back to "temporarily unavailable" with
 * nothing in the config to suggest why. Scanning the variable list gave no hint,
 * because the name looks right.
 */
describe("Bedrock credential resolution", () => {
  beforeEach(() => {
    process.env.AI_PROVIDER = "bedrock";
    process.env.AI_BEDROCK_REGION = "us-east-1";
  });

  it("is configured by the standard AWS names", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    expect(aiConfig.bedrock.configured).toBe(true);
    expect(aiConfig.bedrock.credentialSource).toBe("explicit-keys");
  });

  it("is NOT configured when only the secret is set — the exact production failure", () => {
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    expect(aiConfig.bedrock.configured).toBe(false);
    expect(aiConfig.bedrock.credentialSource).toBe("none");
  });

  it("accepts the legacy AWS_ACCESS_KEY spelling rather than silently failing", () => {
    process.env.AWS_ACCESS_KEY = "AKIAEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    // Older AWS SDKs and boto accepted this name, so it is what people type from
    // memory. Credentials are passed to the client explicitly, so honouring it costs
    // nothing and removes a failure whose only symptom is silence.
    expect(aiConfig.bedrock.configured).toBe(true);
    expect(aiConfig.bedrock.accessKeyId).toBe("AKIAEXAMPLE");
  });

  it("accepts the AI_BEDROCK_ prefixed aliases, matching AI_BEDROCK_REGION", () => {
    process.env.AI_BEDROCK_ACCESS_KEY_ID = "AKIAPREFIXED";
    process.env.AI_BEDROCK_SECRET_ACCESS_KEY = "secret";
    expect(aiConfig.bedrock.configured).toBe(true);
    expect(aiConfig.bedrock.accessKeyId).toBe("AKIAPREFIXED");
  });

  it("prefers the standard name when both spellings are present", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIASTANDARD";
    process.env.AWS_ACCESS_KEY = "AKIALEGACY";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    expect(aiConfig.bedrock.accessKeyId).toBe("AKIASTANDARD");
  });

  it("trims whitespace, because Railway values are pasted by hand", () => {
    process.env.AWS_ACCESS_KEY_ID = "  AKIAEXAMPLE  ";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    // A trailing space produces an opaque 401 that looks like a revoked credential.
    expect(aiConfig.bedrock.accessKeyId).toBe("AKIAEXAMPLE");
  });

  it("treats an empty-string variable as absent", () => {
    process.env.AWS_ACCESS_KEY_ID = "";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    expect(aiConfig.bedrock.configured).toBe(false);
  });
});

describe("credential diagnostics", () => {
  beforeEach(() => {
    process.env.AI_PROVIDER = "bedrock";
    process.env.AI_BEDROCK_REGION = "us-east-1";
  });

  it("names the near-miss instead of only reporting failure", () => {
    process.env.AWS_ACCESS_KEY = "AKIAEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    const diag = aiConfig.credentialDiagnostics;
    expect(diag.legacyNames.join(" ")).toMatch(/AWS_ACCESS_KEY is set but the standard name/);
    expect(diag.hint).toMatch(/rename/i);
  });

  it("points at the near-miss when only the secret resolves", () => {
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    // The hint has to volunteer the likely cause. "Both are required" alone sends the
    // operator to re-check a variable that is already correct.
    expect(aiConfig.credentialDiagnostics.hint).toMatch(/AWS_ACCESS_KEY instead of AWS_ACCESS_KEY_ID/);
  });

  it("lists which variables are present, and never their values", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIASECRETVALUE";
    process.env.AWS_SECRET_ACCESS_KEY = "shhh";
    const diag = aiConfig.credentialDiagnostics;
    expect(diag.present.AWS_ACCESS_KEY_ID).toBe(true);
    expect(diag.present.AWS_SECRET_ACCESS_KEY).toBe(true);
    // The whole point of returning booleans. This endpoint is admin-reachable, and a
    // diagnostic that leaks the credential it is diagnosing is not a diagnostic.
    const serialised = JSON.stringify(diag);
    expect(serialised).not.toContain("AKIASECRETVALUE");
    expect(serialised).not.toContain("shhh");
  });

  it("reports nothing missing and no hint once correctly configured", () => {
    process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
    process.env.AWS_SECRET_ACCESS_KEY = "secret";
    const diag = aiConfig.credentialDiagnostics;
    expect(diag.missing).toEqual([]);
    expect(diag.legacyNames).toEqual([]);
    expect(diag.hint).toBeNull();
    expect(diag.resolved.configured).toBe(true);
  });

  it("tells an operator to check the service, not the project, when nothing is set", () => {
    expect(aiConfig.credentialDiagnostics.hint).toMatch(/on the API service/);
  });
});
