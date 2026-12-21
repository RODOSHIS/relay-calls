
import {
  Client,
  TablesDB,
  ID,
  Permission,
  Role
} from "node-appwrite";

export default async ({ req, res, log, error }) => {
  try {
    const jwt = req.headers["x-appwrite-user-jwt"];
    const userId = req.headers["x-appwrite-user-id"];

    if (!jwt || !userId) {
      return res.json({ error: "Authentication required" }, 401);
    }

    const client = new Client()
      .setEndpoint(process.env.APPWRITE_FUNCTION_API_ENDPOINT)
      .setProject(process.env.APPWRITE_FUNCTION_PROJECT_ID)
      .setJWT(jwt);

    const db = new TablesDB(client);

    const DATABASE_ID = process.env.RELAY_DATABASE_ID;
    const TABLE_ID = process.env.RELAY_CALLS_TABLE_ID;

    const body = req.bodyJson || {};
    const { action, callId } = body;

    // Создание звонка
    if (action === "create") {
      const { calleeId, mode, offer } = body;

      if (!calleeId || calleeId === userId) {
        return res.json({ error: "Invalid recipient" }, 400);
      }

      if (!["audio", "video"].includes(mode)) {
        return res.json({ error: "Invalid call mode" }, 400);
      }

      const now = Date.now();

      const call = await db.createRow({
        databaseId: DATABASE_ID,
        tableId: TABLE_ID,
        rowId: ID.unique(),
        data: {
          callerId: userId,
          calleeId,
          status: "ringing",
          mode,
          offer: offer || "",
          answer: "",
          callerCandidates: "[]",
          calleeCandidates: "[]",
          createdAt: now,
          updatedAt: now
        },
        permissions: [
          Permission.read(Role.user(userId)),
          Permission.update(Role.user(userId)),
          Permission.read(Role.user(calleeId)),
          Permission.update(Role.user(calleeId))
        ]
      });

      return res.json({ success: true, call }, 201);
    }

    // Для остальных действий нужен ID звонка
    if (!callId) {
      return res.json({ error: "callId is required" }, 400);
    }

    const call = await db.getRow({
      databaseId: DATABASE_ID,
      tableId: TABLE_ID,
      rowId: callId
    });

    if (call.callerId !== userId && call.calleeId !== userId) {
      return res.json({ error: "Access denied" }, 403);
    }

    const now = Date.now();
    let data = {};

    if (action === "accept") {
      if (userId !== call.calleeId || call.status !== "ringing") {
        return res.json({ error: "Cannot accept this call" }, 403);
      }

      data = {
        status: "accepted",
        answer: body.answer || "",
        updatedAt: now
      };
    } else if (action === "reject") {
      if (userId !== call.calleeId || call.status !== "ringing") {
        return res.json({ error: "Cannot reject this call" }, 403);
      }

      data = { status: "rejected", updatedAt: now };
    } else if (action === "end") {
      if (["ended", "rejected"].includes(call.status)) {
        return res.json({ error: "Call already finished" }, 409);
      }

      data = { status: "ended", updatedAt: now };
    } else if (action === "set-offer") {
      if (userId !== call.callerId || call.status !== "ringing") {
        return res.json({ error: "Cannot set offer" }, 403);
      }

      data = { offer: body.offer || "", updatedAt: now };
    } else if (action === "set-answer") {
      if (userId !== call.calleeId || call.status !== "ringing") {
        return res.json({ error: "Cannot set answer" }, 403);
      }

      data = { answer: body.answer || "", updatedAt: now };
    } else {
      return res.json({ error: "Unknown action" }, 400);
    }

    const updated = await db.updateRow({
      databaseId: DATABASE_ID,
      tableId: TABLE_ID,
      rowId: callId,
      data
    });

    return res.json({ success: true, call: updated });

  } catch (err) {
    error(err.message);
    return res.json({
      error: "Call operation failed",
      details: err.message
    }, 500);
  }
};
