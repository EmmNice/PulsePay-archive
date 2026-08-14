/**
 * PulsePay AI layer.
 *
 * Import from here. Features must not reach into adapters, the factory or a
 * provider SDK — that is what keeps the provider replaceable.
 *
 *   PulsePay feature → AIService → IAIProvider adapter → Bedrock (today)
 *                                                      → PulseAssist (later)
 */

export { AIService } from "./AIService.js";
export type { AssistantReply } from "./AIService.js";
export { aiConfig } from "./config/AIConfig.js";
export { AIProviderFactory } from "./AIProviderFactory.js";
export type { AIProviderName, IAIProvider } from "./types/IAIProvider.js";
export type { AIHealth, AIMessage, AITask } from "./types/dtos.js";
export { AIError, classifyAIError } from "./types/errors.js";
export type { FinancialContext } from "./prompts/fin.js";
export { formatFinancialContext, buildFinFallbackReply } from "./prompts/fin.js";
export type { GeneralAssistantContext } from "./prompts/general.js";
export { redactForModel } from "./redact.js";
