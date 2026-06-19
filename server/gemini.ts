/**
 * Gemini AI client for PulsePay
 * Powers AI financial assistant features
 */
import { GoogleGenAI } from "@google/genai";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

export const geminiEnabled = !!GEMINI_API_KEY;

if (!geminiEnabled) {
  console.warn("[Gemini] GEMINI_API_KEY not set — AI features disabled.");
}

export const ai = geminiEnabled
  ? new GoogleGenAI({ apiKey: GEMINI_API_KEY! })
  : null;

/**
 * Ask the AI assistant a financial question
 */
export async function askAssistant(userMessage: string, context?: string): Promise<string> {
  if (!ai) return "AI assistant is not configured yet.";

  const systemPrompt = `You are PulseAI, a helpful financial assistant for PulsePay — Nigeria's digital wallet app. 
You help users with questions about their wallet, bill payments (airtime, data, electricity, cable TV), 
transfers, savings (Pulse Vault), and general financial advice relevant to Nigeria.
Keep responses concise, friendly, and practical. ${context ? `User context: ${context}` : ""}`;

  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: [
      { role: "user", parts: [{ text: `${systemPrompt}\n\nUser: ${userMessage}` }] },
    ],
    config: { maxOutputTokens: 8192 },
  });

  return response.text ?? "Sorry, I couldn't process that. Please try again.";
}
