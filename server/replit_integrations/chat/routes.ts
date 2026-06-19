import type { Express, Request, Response } from "express";
import { GoogleGenAI } from "@google/genai";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const ai = GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: GEMINI_API_KEY })
  : null;

export function registerChatRoutes(app: Express): void {
  // AI financial assistant endpoint
  app.post("/api/ai/assistant", async (req: Request, res: Response) => {
    try {
      if (!ai) {
        return res.status(503).json({ error: "AI assistant not configured." });
      }

      const { message } = req.body;
      if (!message) return res.status(400).json({ error: "Message is required" });

      const systemPrompt = `You are PulseAI, a helpful financial assistant for PulsePay — Nigeria's digital wallet app.
You help users with questions about their wallet, bill payments (airtime, data, electricity, cable TV),
transfers, savings (Pulse Vault), KYC verification, and general financial advice for Nigeria.
Be concise, friendly, and practical. Respond in plain text only.`;

      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents: [{ role: "user", parts: [{ text: `${systemPrompt}\n\nUser: ${message}` }] }],
        config: { maxOutputTokens: 8192 },
      });

      res.json({ reply: response.text ?? "Sorry, I couldn't process that. Please try again." });
    } catch (error) {
      console.error("[Gemini] Error:", error);
      res.status(500).json({ error: "AI request failed." });
    }
  });
}
