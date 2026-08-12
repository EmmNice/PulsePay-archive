import type { Express, Request, Response } from "express";
import { GoogleGenAI } from "@google/genai";
import { db } from "../../db";
import { chatMessages, chatRooms } from "@workspace/db";
import { eq, asc } from "drizzle-orm";

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const ai = GEMINI_API_KEY
  ? new GoogleGenAI({ apiKey: GEMINI_API_KEY })
  : null;

const SYSTEM_PROMPT = `You are PulseAI, a helpful financial assistant for PulsePay — Nigeria's digital wallet app.
You help users with questions about their wallet, bill payments (airtime, data, electricity, cable TV),
bank transfers, savings (Pulse Vault), virtual USD cards, KYC verification, and general financial advice for Nigeria.
Be concise, friendly, and practical. Format responses in plain text only (no markdown). Keep answers under 150 words.`;

async function generateRoomTitle(firstMessage: string): Promise<string | null> {
  if (!ai) return null;
  try {
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [{
        role: "user",
        parts: [{ text: `Generate a very short chat title (4-6 words max, no punctuation) that summarizes this support message: "${firstMessage.slice(0, 200)}"` }],
      }],
      config: { maxOutputTokens: 20 },
    });
    const title = response.text?.trim().replace(/^["']|["']$/g, "") ?? null;
    return title && title.length > 3 ? title : null;
  } catch {
    return null;
  }
}

export function registerChatRoutes(app: Express): void {
  // AI financial assistant endpoint with multi-turn context
  app.post("/api/ai/assistant", async (req: Request, res: Response) => {
    try {
      if (!ai) {
        { res.status(503).json({ error: "AI assistant not configured." }); return; }
      }

      const { message, roomId } = req.body;
      if (!message) { res.status(400).json({ error: "Message is required" }); return; }

      // Build multi-turn context from chat history if roomId provided
      let contents: any[] = [];

      if (roomId) {
        try {
          const history = await db
            .select()
            .from(chatMessages)
            .where(eq(chatMessages.roomId, roomId))
            .orderBy(asc(chatMessages.createdAt))
            .limit(20);

          for (const msg of history) {
            if (msg.senderId === "ai") {
              contents.push({ role: "model", parts: [{ text: msg.message }] });
            } else if (!msg.isAdmin) {
              contents.push({ role: "user", parts: [{ text: msg.message }] });
            }
          }
        } catch { /* ignore history errors */ }
      }

      // Add current message
      contents.push({ role: "user", parts: [{ text: `${SYSTEM_PROMPT}\n\nUser: ${message}` }] });

      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents,
        config: { maxOutputTokens: 512 },
      });

      const reply = response.text?.trim() ?? "Sorry, I couldn't process that. Please try again.";

      // Auto-generate room title if this is the first user message
      if (roomId) {
        try {
          const [room] = await db.select({ title: chatRooms.title }).from(chatRooms).where(eq(chatRooms.id, roomId));
          if (room && !room.title) {
            const title = await generateRoomTitle(message);
            if (title) {
              await db.update(chatRooms).set({ title }).where(eq(chatRooms.id, Number(roomId)));
            }
          }
        } catch { /* non-fatal */ }
      }

      res.json({ reply });
    } catch (error) {
      console.error("[Gemini] Error:", error);
      res.status(500).json({ error: "AI request failed." });
    }
  });

  // Generate title for an existing room based on first message
  app.post("/api/ai/generate-title", async (req: Request, res: Response) => {
    try {
      const { roomId, firstMessage } = req.body;
      if (!roomId || !firstMessage) { res.status(400).json({ error: "roomId and firstMessage required" }); return; }
      const title = await generateRoomTitle(firstMessage);
      if (title) {
        await db.update(chatRooms).set({ title }).where(eq(chatRooms.id, roomId));
      }
      res.json({ title: title ?? null });
    } catch (error) {
      console.error("[AI title] Error:", error);
      res.status(500).json({ error: "Title generation failed." });
    }
  });
}
