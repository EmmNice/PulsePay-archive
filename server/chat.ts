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
    ws.on("message", async (raw) => {
      try {
        const msg = JSON.parse(raw.toString());

        switch (msg.type) {
          case "auth": {
            const client: ChatClient = {
              ws,
              userId: msg.userId,
              userName: msg.userName || "User",
              isAdmin: !!msg.isAdmin,
            };
            clients.set(ws, client);
            if (msg.isAdmin) {
              adminSockets.add(ws);
              sendToWs(ws, { type: "rooms_list", rooms: await getRoomsWithMeta() });
            }
            break;
          }

          case "join_room": {
            const client = clients.get(ws);
            if (!client) break;
            client.roomId = msg.roomId;
            const messages = await db.select().from(chatMessages)
              .where(eq(chatMessages.roomId, msg.roomId))
              .orderBy(chatMessages.createdAt)
              .limit(100);
            sendToWs(ws, { type: "history", messages, roomId: msg.roomId });
            // Mark user messages as read when admin joins
            if (client.isAdmin) {
              await db.update(chatMessages)
                .set({ isRead: true })
                .where(and(eq(chatMessages.roomId, msg.roomId), eq(chatMessages.isAdmin, false)));
              broadcastToAdmins({ type: "rooms_list", rooms: await getRoomsWithMeta() });
            }
            break;
          }

          case "message": {
            const client = clients.get(ws);
            if (!client || !msg.message?.trim()) break;
            const [saved] = await db.insert(chatMessages).values({
              roomId: msg.roomId,
              senderId: client.userId,
              senderName: client.userName,
              isAdmin: client.isAdmin,
              message: msg.message.trim(),
              isRead: false,
            }).returning();
            await db.update(chatRooms).set({ updatedAt: new Date() }).where(eq(chatRooms.id, msg.roomId));
            // Send to all in this room
            broadcastToRoom(msg.roomId, { type: "message", message: saved });
            // Notify admins not in this room
            const notif = { type: "new_message_notify", roomId: msg.roomId, senderName: client.userName, preview: msg.message.slice(0, 60) };
            Array.from(adminSockets).forEach(adminWs => {
              const ac = clients.get(adminWs);
              if (ac && ac.roomId !== msg.roomId) sendToWs(adminWs, notif);
            });
            // Refresh rooms list for all admins
            broadcastToAdmins({ type: "rooms_list", rooms: await getRoomsWithMeta() });
            break;
          }

          case "typing": {
            const client = clients.get(ws);
            if (!client) break;
            broadcastToRoom(msg.roomId, { type: "typing", userName: client.userName, isAdmin: client.isAdmin }, ws);
            break;
          }

          case "get_rooms": {
            const client = clients.get(ws);
            if (client?.isAdmin) sendToWs(ws, { type: "rooms_list", rooms: await getRoomsWithMeta() });
            break;
          }
        }
      } catch (e) {
        console.error("[WS]", e);
      }
    });

    ws.on("close", () => {
      clients.delete(ws);
      adminSockets.delete(ws);
    });
  });

  return wss;
}

function sendToWs(ws: WebSocket, data: object) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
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
    const [lastMsg] = await db.select().from(chatMessages)
      .where(eq(chatMessages.roomId, r.id))
      .orderBy(desc(chatMessages.createdAt))
      .limit(1);
    const unread = await db.select().from(chatMessages)
      .where(and(eq(chatMessages.roomId, r.id), eq(chatMessages.isAdmin, false), eq(chatMessages.isRead, false)));
    result.push({ ...r, lastMessage: lastMsg || null, unreadCount: unread.length });
  }
  return result;
}
