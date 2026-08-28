import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

/**
 * What we actually send to Bedrock.
 *
 * Real credentials are an owner action, so these tests intercept the AWS SDK
 * client and assert the request we hand it. That is the part that can be wrong in
 * our code: a misshaped ConverseCommand fails identically whether or not
 * credentials exist, and without this the first evidence would be a production
 * ValidationException.
 */

const send = vi.fn();
const clientConstructor = vi.fn();

vi.mock("@aws-sdk/client-bedrock-runtime", () => ({
  BedrockRuntimeClient: class {
    constructor(config: unknown) {
      clientConstructor(config);
    }
    send = send;
  },
  // Keep the command's input where the test can read it.
  ConverseCommand: class {
    constructor(public readonly input: any) {}
  },
}));

const { BedrockAdapter } = await import("../adapters/BedrockAdapter.js");
const { AIEmptyResponseError, AIModelUnavailableError, AINotConfiguredError, AIRateLimitError } =
  await import("../types/errors.js");

const ENV = [
  "AI_BEDROCK_REGION",
  "AWS_REGION",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "BEDROCK_FIN_AI_MODEL",
  "BEDROCK_GENERAL_AI_MODEL",
  "AWS_BEDROCK_MODEL_ID",
  "FIN_AI_MAX_TOKENS",
];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
  send.mockReset();
  clientConstructor.mockReset();
});

afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function configureBedrock(): void {
  process.env.AI_BEDROCK_REGION = "eu-west-1";
  process.env.AWS_ACCESS_KEY_ID = "AKIAEXAMPLE";
  process.env.AWS_SECRET_ACCESS_KEY = "shhh";
}

function okResponse(text: string) {
  return {
    output: { message: { content: [{ text }] } },
    usage: { inputTokens: 120, outputTokens: 40 },
    stopReason: "end_turn",
  };
}

describe("BedrockAdapter", () => {
  it("refuses to call when nothing is configured", async () => {
    const adapter = new BedrockAdapter();
    expect(adapter.isConfigured()).toBe(false);
    await expect(
      adapter.generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "hi" }] }),
    ).rejects.toBeInstanceOf(AINotConfiguredError);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends the system prompt in the system block, not in the user turn", async () => {
    configureBedrock();
    send.mockResolvedValue(okResponse("₦10 per bank transfer."));
    const adapter = new BedrockAdapter();

    const result = await adapter.generateText({
      task: "general",
      systemPrompt: "You are PulseAssist.",
      messages: [{ role: "user", text: "What are the fees?" }],
    });

    const input = send.mock.calls[0][0].input;
    expect(input.system).toEqual([{ text: "You are PulseAssist." }]);
    expect(input.messages).toEqual([{ role: "user", content: [{ text: "What are the fees?" }] }]);
    expect(result.text).toBe("₦10 per bank transfer.");
    expect(result.provider).toBe("bedrock");
    expect(result.usage).toEqual({ inputTokens: 120, outputTokens: 40 });
  });

  it("uses the model configured for the task", async () => {
    configureBedrock();
    process.env.BEDROCK_GENERAL_AI_MODEL = "cheap.model-v1";
    process.env.BEDROCK_FIN_AI_MODEL = "reasoning.model-v2";
    send.mockResolvedValue(okResponse("ok"));
    const adapter = new BedrockAdapter();

    await adapter.generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "a" }] });
    expect(send.mock.calls[0][0].input.modelId).toBe("cheap.model-v1");

    await adapter.generateText({ task: "fin", systemPrompt: "s", messages: [{ role: "user", text: "a" }] });
    expect(send.mock.calls[1][0].input.modelId).toBe("reasoning.model-v2");
  });

  it("applies the per-task token ceiling", async () => {
    configureBedrock();
    process.env.FIN_AI_MAX_TOKENS = "1234";
    send.mockResolvedValue(okResponse("ok"));

    await new BedrockAdapter().generateText({
      task: "fin",
      systemPrompt: "s",
      messages: [{ role: "user", text: "a" }],
    });

    expect(send.mock.calls[0][0].input.inferenceConfig.maxTokens).toBe(1234);
  });

  it("maps assistant turns to the role Bedrock expects", async () => {
    configureBedrock();
    send.mockResolvedValue(okResponse("ok"));

    await new BedrockAdapter().generateText({
      task: "fin",
      systemPrompt: "s",
      messages: [
        { role: "user", text: "first" },
        { role: "assistant", text: "reply" },
        { role: "user", text: "second" },
      ],
    });

    expect(send.mock.calls[0][0].input.messages.map((m: any) => m.role)).toEqual([
      "user",
      "assistant",
      "user",
    ]);
  });

  it("passes explicit credentials only when both parts are present", async () => {
    process.env.AI_BEDROCK_REGION = "us-east-1";
    process.env.AWS_PROFILE = "pulsepay";
    send.mockResolvedValue(okResponse("ok"));

    await new BedrockAdapter().generateText({
      task: "general",
      systemPrompt: "s",
      messages: [{ role: "user", text: "a" }],
    });

    // Omitted, not undefined: passing `credentials: undefined` disables the SDK's
    // default chain, which is how a task role or instance profile resolves.
    const config = clientConstructor.mock.calls[0][0];
    expect("credentials" in config).toBe(false);
    expect(config.region).toBe("us-east-1");
    delete process.env.AWS_PROFILE;
  });

  it("treats an empty completion as its own failure, not an outage", async () => {
    configureBedrock();
    send.mockResolvedValue({ output: { message: { content: [] } }, stopReason: "max_tokens" });

    await expect(
      new BedrockAdapter().generateText({
        task: "fin",
        systemPrompt: "s",
        messages: [{ role: "user", text: "a" }],
      }),
    ).rejects.toBeInstanceOf(AIEmptyResponseError);
  });

  it("classifies AWS service exceptions", async () => {
    configureBedrock();
    const adapter = new BedrockAdapter();

    send.mockRejectedValueOnce(Object.assign(new Error("Rate exceeded"), { name: "ThrottlingException" }));
    await expect(
      adapter.generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "a" }] }),
    ).rejects.toBeInstanceOf(AIRateLimitError);

    send.mockRejectedValueOnce(
      Object.assign(new Error("model id invalid"), { name: "ValidationException" }),
    );
    await expect(
      adapter.generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "a" }] }),
    ).rejects.toBeInstanceOf(AIModelUnavailableError);
  });

  it("reports health from observed calls without making a billable one", async () => {
    configureBedrock();
    const adapter = new BedrockAdapter();

    const before = await adapter.healthCheck();
    expect(before.configured).toBe(true);
    expect(before.reachable).toBe(true);
    expect(send).not.toHaveBeenCalled();

    send.mockRejectedValueOnce(Object.assign(new Error("denied"), { name: "AccessDeniedException" }));
    await adapter
      .generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "a" }] })
      .catch(() => {});

    const after = await adapter.healthCheck();
    expect(after.reachable).toBe(false);
    expect(after.lastFailureCode).toBe("AUTHENTICATION_ERROR");

    send.mockResolvedValueOnce(okResponse("back"));
    await adapter.generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "a" }] });
    expect((await adapter.healthCheck()).reachable).toBe(true);
  });

  it("parses structured output and rejects unparseable output", async () => {
    configureBedrock();
    const adapter = new BedrockAdapter();

    send.mockResolvedValueOnce(okResponse('```json\n{"category":"electricity"}\n```'));
    const parsed = await adapter.generateStructuredResponse<{ category: string }>({
      task: "fin",
      systemPrompt: "categorise",
      shapeDescription: '{ "category": string }',
      messages: [{ role: "user", text: "NEPA bill" }],
    });
    expect(parsed.data.category).toBe("electricity");

    send.mockResolvedValueOnce(okResponse("I cannot categorise that"));
    await expect(
      adapter.generateStructuredResponse({
        task: "fin",
        systemPrompt: "categorise",
        shapeDescription: "{}",
        messages: [{ role: "user", text: "x" }],
      }),
    ).rejects.toThrow(/parseable JSON/);
  });

  it("rebuilds the client when the region changes", async () => {
    configureBedrock();
    send.mockResolvedValue(okResponse("ok"));
    const adapter = new BedrockAdapter();

    await adapter.generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "a" }] });
    process.env.AI_BEDROCK_REGION = "us-west-2";
    await adapter.generateText({ task: "general", systemPrompt: "s", messages: [{ role: "user", text: "a" }] });

    expect(clientConstructor).toHaveBeenCalledTimes(2);
    expect(clientConstructor.mock.calls[1][0].region).toBe("us-west-2");
  });
});
