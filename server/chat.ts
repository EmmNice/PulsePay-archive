import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "http";
import { db } from "./db";
import { chatRooms, chatMessages } from "@shared/schema";
import { users } from "@shared/models/auth";
import { eq, desc, and } from "drizzle-orm";

interface ChatClient {
  ws: WebSocket;
  userId: string;
  userName: string;
  isAdmin: boolean;
  roomId?: number;
}

const clients = new Map<WebSocket, ChatClient>();
const adminSockets = new Set<WebSocket>();

export function setupChatWebSocket(httpServer: Server) {
  const wss = new WebSocketServer({ server: httpServer, path: "/ws/chat" });

  wss.on("connection", (ws) => {
    // Set a ping interval to keep connections alive and detect dead clients
    const pingInterval = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      } else {
        clearInterval(pingInterval);
      }
    }, 30000);

    ws.on("pong", () => {
      // Connection is alive
    });

    ws.on("message", async (raw) => {
      try {
        let msg: any;
        try {
          msg = JSON.parse(raw.toString());
        } catch {
          console.warn("[WS] Invalid JSON received — ignoring");
          return;
        }

        if (!msg || typeof msg !== "object" || !msg.type) return;

        switch (msg.type) {
          case "auth": {
            if (!msg.userId) break;
            const client: ChatClient = {
              ws,
              userId: String(msg.userId),
              userName: msg.userName || "User",
              isAdmin: !!msg.isAdmin,
            };
            clients.set(ws, client);
            if (msg.isAdmin) {
              adminSockets.add(ws);
              try {
                sendToWs(ws, { type: "rooms_list", rooms: await getRoomsWithMeta() });
              } catch (e) {
                console.error("[WS] auth/rooms_list error:", e);
              }
            }
            break;
          }

          case "join_room": {
            const client = clients.get(ws);
            if (!client || !msg.roomId) break;
            client.roomId = Number(msg.roomId);
            try {
              const messages = await db.select().from(chatMessages)
                .where(eq(chatMessages.roomId, client.roomId))
                .orderBy(chatMessages.createdAt)
                .limit(100);
              sendToWs(ws, { type: "history", messages, roomId: client.roomId });
              if (client.isAdmin) {
                await db.update(chatMessages)
                  .set({ isRead: true })
                  .where(and(eq(chatMessages.roomId, client.roomId), eq(chatMessages.isAdmin, false)));
                broadcastToAdmins({ type: "rooms_list", rooms: await getRoomsWithMeta() });
              }
            } catch (e) {
              console.error("[WS] join_room error:", e);
            }
            break;
          }

          case "message": {
            const client = clients.get(ws);
            if (!client || !msg.message?.trim() || !msg.roomId) break;
            try {
              // Ensure room exists before inserting message
              const [room] = await db.select({ id: chatRooms.id })
                .from(chatRooms).where(eq(chatRooms.id, Number(msg.roomId)));
              if (!room) {
                // Create the room if it doesn't exist yet
                await db.insert(chatRooms).values({
                  userId: client.userId,
                  status: "open",
                }).onConflictDoNothing();
              }
              const [saved] = await db.insert(chatMessages).values({
                roomId: Number(msg.roomId),
                senderId: client.userId,
                senderName: client.userName,
                isAdmin: client.isAdmin,
                message: msg.message.trim(),
                isRead: false,
              }).returning();
              await db.update(chatRooms)
                .set({ updatedAt: new Date() })
                .where(eq(chatRooms.id, Number(msg.roomId)));
              broadcastToRoom(Number(msg.roomId), { type: "message", message: saved });
              const notif = { type: "new_message_notify", roomId: msg.roomId, senderName: client.userName, preview: msg.message.slice(0, 60) };
              Array.from(adminSockets).forEach(adminWs => {
                const ac = clients.get(adminWs);
                if (ac && ac.roomId !== Number(msg.roomId)) sendToWs(adminWs, notif);
              });
              broadcastToAdmins({ type: "rooms_list", rooms: await getRoomsWithMeta() });
            } catch (e) {
              console.error("[WS] message error:", e);
              sendToWs(ws, { type: "error", message: "Failed to send message. Please try again." });
            }
            break;
          }

          case "typing": {
            const client = clients.get(ws);
            if (!client || !msg.roomId) break;
            broadcastToRoom(Number(msg.roomId), { type: "typing", userName: client.userName, isAdmin: client.isAdmin }, ws);
            break;
          }

          case "get_rooms": {
            const client = clients.get(ws);
            if (client?.isAdmin) {
              try {
                sendToWs(ws, { type: "rooms_list", rooms: await getRoomsWithMeta() });
              } catch (e) {
                console.error("[WS] get_rooms error:", e);
              }
            }
            break;
          }

          default:
            // Unknown message type — ignore silently
            break;
        }
      } catch (e) {
        // Top-level catch — NEVER let a WS message crash the server process
        console.error("[WS] Unhandled message error:", e);
      }
    });

    ws.on("close", () => {
      clearInterval(pingInterval);
      clients.delete(ws);
      adminSockets.delete(ws);
    });

    ws.on("error", (e) => {
      // Absorb socket errors — don't let them propagate to the process
      console.error("[WS] Socket error:", e.message);
      clearInterval(pingInterval);
      clients.delete(ws);
      adminSockets.delete(ws);
    });
  });

  // Global WSS error handler — prevents unhandled 'error' events from crashing node
  wss.on("error", (e) => {
    console.error("[WSS] Server error:", e.message);
  });

  return wss;
}

function sendToWs(ws: WebSocket, data: object) {
  try {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  } catch (e) {
    console.error("[WS] sendToWs error:", e);
  }
}

function broadcastToRoom(roomId: number, data: object, exclude?: WebSocket) {
  Array.from(clients.entries()).forEach(([ws, c]) => {
    if (c.roomId === roomId && ws !== exclude) sendToWs(ws, data);
  });
}

function broadcastToAdmins(data: object) {
  Array.from(adminSockets).forEach(ws => sendToWs(ws, data));
}

async function getRoomsWithMeta() {
  try {
    const rooms = await db.select({
      id: chatRooms.id,
      userId: chatRooms.userId,
      status: chatRooms.status,
      updatedAt: chatRooms.updatedAt,
      createdAt: chatRooms.createdAt,
      firstName: users.firstName,
      lastName: users.lastName,
      email: users.email,
    })
      .from(chatRooms)
      .leftJoin(users, eq(chatRooms.userId, users.id))
      .orderBy(desc(chatRooms.updatedAt));

    const result = [];
    for (const r of rooms) {
      try {
        const [lastMsg] = await db.select().from(chatMessages)
          .where(eq(chatMessages.roomId, r.id))
          .orderBy(desc(chatMessages.createdAt))
          .limit(1);
        const unread = await db.select().from(chatMessages)
          .where(and(eq(chatMessages.roomId, r.id), eq(chatMessages.isAdmin, false), eq(chatMessages.isRead, false)));
        result.push({ ...r, lastMessage: lastMsg || null, unreadCount: unread.length });
      } catch (e) {
        result.push({ ...r, lastMessage: null, unreadCount: 0 });
      }
    }
    return result;
  } catch (e) {
    console.error("[WS] getRoomsWithMeta error:", e);
    return [];
  }
}
