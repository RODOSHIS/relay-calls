
import {
  Client,
  Account,
  TablesDB,
  ID,
  Query,
  Permission,
  Role
} from "node-appwrite";

export default async ({ req, res, error, log }) => {
  try {
    const jwt = req.headers["x-appwrite-user-jwt"];
    const apiKey = req.headers["x-appwrite-key"];

    if (!jwt || !apiKey) {
      return res.json({ error: "Authentication required" }, 401);
    }

    const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT;
    const project = process.env.APPWRITE_FUNCTION_PROJECT_ID;

    log("APPWRITE endpoint: " + endpoint);
    log("Project ID exists: " + Boolean(project));

    if (!endpoint || !project) {
      throw new Error("Appwrite endpoint or project ID is missing");
    }

    // Проверяем пользователя
    const userClient = new Client()
      .setEndpoint(endpoint)
      .setProject(project)
      .setJWT(jwt);

    const account = new Account(userClient);

    log("Проверка подключения: начинаю account.get");

    let user;

    try {
      user = await account.get();
      log("Проверка подключения: account.get выполнен");
    } catch (e) {
      log("AUTH ERROR: " + JSON.stringify({
        message: e.message,
        cause: e.cause?.message,
        code: e.cause?.code,
        name: e.cause?.name
      }));
      throw e;
    }

    const userId = user.$id;

    // Серверное подключение
    const serverClient = new Client()
      .setEndpoint(endpoint)
      .setProject(project)
      .setKey(apiKey);

    const db = new TablesDB(serverClient);

    const databaseId = process.env.RELAY_DATABASE_ID;
    const tableId = process.env.RELAY_CALLS_TABLE_ID;

    if (!databaseId || !tableId) {
      throw new Error("Database ID or Calls Table ID is missing");
    }

    const body = req.bodyJson || {};
    const { action, callId } = body;

    // Создание звонка
    if (action === "create") {
      const { calleeId, mode, offer = "" } = body;

      if (!calleeId || calleeId === userId) {
        return res.json({ error: "Invalid recipient" }, 400);
      }

      if (!["audio", "video"].includes(mode)) {
        return res.json({ error: "Invalid mode" }, 400);
      }

      const now = Date.now();

      const row = await db.createRow({
        databaseId,
        tableId,
        rowId: ID.unique(),
        data: {
          callerId: userId,
          calleeId,
          status: "ringing",
          mode,
          offer,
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

      return res.json({ success: true, call: row }, 201);
    }

    // Входящие звонки
    if (action === "incoming") {
      const result = await db.listRows({
        databaseId,
        tableId,
        queries: [
          Query.equal("calleeId", userId),
          Query.equal("status", "ringing"),
          Query.orderDesc("createdAt"),
          Query.limit(1)
        ]
      });

      const row = result.rows?.[0];

      if (!row || Date.now() - row.createdAt > 60000) {
        return res.json({ success: true, call: null });
      }

      return res.json({ success: true, call: row });
    }

    if (!callId) {
      return res.json({ error: "callId required" }, 400);
    }

    // Получение звонка
    const row = await db.getRow({
      databaseId,
      tableId,
      rowId: callId
    });

    if (row.callerId !== userId && row.calleeId !== userId) {
      return res.json({ error: "Access denied" }, 403);
    }

    if (action === "get") {
      return res.json({ success: true, call: row });
    }

    const now = Date.now();
    let data = {};

    if (action === "accept") {
      if (userId !== row.calleeId || row.status !== "ringing") {
        return res.json({ error: "Cannot accept call" }, 403);
      }

      data = {
        status: "accepted",
        answer: body.answer || "",
        updatedAt: now
      };

    } else if (action === "reject") {
      if (userId !== row.calleeId || row.status !== "ringing") {
        return res.json({ error: "Cannot reject call" }, 403);
      }

      data = {
        status: "rejected",
        updatedAt: now
      };

    } else if (action === "end" || action === "missed") {
      data = {
        status: action === "end" ? "ended" : "missed",
        updatedAt: now
      };

    } else if (action === "set-offer") {
      if (userId !== row.callerId) {
        return res.json({ error: "Access denied" }, 403);
      }

      data = {
        offer: body.offer || "",
        updatedAt: now
      };

    } else if (action === "set-answer") {
      if (userId !== row.calleeId) {
        return res.json({ error: "Access denied" }, 403);
      }

      data = {
        answer: body.answer || "",
        status: "accepted",
        updatedAt: now
      };

    } else if (action === "add-candidate") {
      const field = userId === row.callerId
        ? "callerCandidates"
        : "calleeCandidates";

      const candidates = JSON.parse(row[field] || "[]");

      candidates.push(body.candidate);

      data = {
        [field]: JSON.stringify(candidates),
        updatedAt: now
      };

    } else {
      return res.json({ error: "Unknown action" }, 400);
    }

    const updated = await db.updateRow({
      databaseId,
      tableId,
      rowId: callId,
      data
    });

    return res.json({ success: true, call: updated });

  } catch (err) {
    error(err);

    log("FUNCTION ERROR: " + JSON.stringify({
      message: err.message,
      cause: err.cause?.message,
      code: err.cause?.code,
      name: err.cause?.name
    }));

    return res.json({
      error: "Call operation failed",
      details: err.message
    }, 500);
  }
};
