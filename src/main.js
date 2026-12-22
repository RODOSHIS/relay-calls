import {
  Client,
  Account,
  TablesDB,
  ID,
  Query,
  Permission,
  Role
} from "node-appwrite";

const MAX_SIGNAL_LENGTH = 200000;
const MAX_CANDIDATES = 256;
const TERMINAL_STATUSES = new Set(["ended", "rejected", "missed"]);

export default async ({ req, res, error, log }) => {
  try {
    const jwt = req.headers["x-appwrite-user-jwt"];
    // Appwrite injects the per-execution ephemeral API key in the request header at runtime.
    // APPWRITE_FUNCTION_API_KEY is available during build, not runtime.
    const apiKey = req.headers["x-appwrite-key"] || process.env.APPWRITE_FUNCTION_API_KEY;

    if (!jwt) {
      return res.json({ success: false, error: "AUTH_REQUIRED", message: "Authentication required" }, 401);
    }
    if (!apiKey) {
      throw new Error("APPWRITE_FUNCTION_API_KEY is missing from function environment variables");
    }

    const endpoint = process.env.APPWRITE_FUNCTION_API_ENDPOINT;
    const project = process.env.APPWRITE_FUNCTION_PROJECT_ID;
    const databaseId = process.env.RELAY_DATABASE_ID;
    const tableId = process.env.RELAY_CALLS_TABLE_ID;

    if (!endpoint || !project || !databaseId || !tableId) {
      throw new Error("Missing Appwrite endpoint, project, database ID, or Calls table ID");
    }

    // Authenticate the caller with their own session JWT.
    const userClient = new Client()
      .setEndpoint(endpoint)
      .setProject(project)
      .setJWT(jwt);
    const account = new Account(userClient);
    const user = await account.get();
    const userId = user.$id;

    // Use the function's private API key only on the server.
    const serverClient = new Client()
      .setEndpoint(endpoint)
      .setProject(project)
      .setKey(apiKey);
    const db = new TablesDB(serverClient);

    const body = req.bodyJson || {};
    const action = String(body.action || "");
    const callId = String(body.callId || "");
    const now = Date.now();

    const fail = (message, status = 400, code = "INVALID_REQUEST") =>
      res.json({ success: false, error: code, message }, status);

    const getParticipantCall = async () => {
      if (!callId) return { response: fail("callId required") };
      let row;
      try {
        row = await db.getRow({ databaseId, tableId, rowId: callId });
      } catch (e) {
        if (e.code === 404) return { response: fail("Call not found", 404, "CALL_NOT_FOUND") };
        throw e;
      }
      if (row.callerId !== userId && row.calleeId !== userId) {
        return { response: fail("Access denied", 403, "FORBIDDEN") };
      }
      return { row };
    };

    if (action === "create") {
      const calleeId = String(body.calleeId || "");
      const mode = body.mode;
      if (!calleeId || calleeId.length > 64 || calleeId === userId) {
        return fail("Invalid recipient");
      }
      if (mode !== "audio" && mode !== "video") return fail("Invalid mode");

      const row = await db.createRow({
        databaseId,
        tableId,
        rowId: ID.unique(),
        data: {
          callerId: userId,
          calleeId,
          status: "ringing",
          mode,
          offer: "",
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

    if (action === "incoming") {
      const result = await db.listRows({
        databaseId,
        tableId,
        queries: [
          Query.equal("calleeId", userId),
          Query.equal("status", "ringing"),
          Query.orderDesc("createdAt"),
          Query.limit(10)
        ]
      });
      const row = (result.rows || []).find((item) => now - Number(item.createdAt || 0) <= 60000) || null;
      return res.json({ success: true, call: row });
    }

    const found = await getParticipantCall();
    if (found.response) return found.response;
    const row = found.row;

    if (action === "get") return res.json({ success: true, call: row });

    if (TERMINAL_STATUSES.has(row.status)) {
      return fail("Call has already finished", 409, "CALL_FINISHED");
    }

    let data;

    if (action === "accept") {
      if (userId !== row.calleeId || row.status !== "ringing") {
        return fail("Cannot accept call", 403, "FORBIDDEN");
      }
      const answer = String(body.answer || "");
      if (!answer || answer.length > MAX_SIGNAL_LENGTH) return fail("Invalid answer");
      data = { status: "accepted", answer, updatedAt: now };

    } else if (action === "reject") {
      if (userId !== row.calleeId || row.status !== "ringing") {
        return fail("Cannot reject call", 403, "FORBIDDEN");
      }
      data = { status: "rejected", updatedAt: now };

    } else if (action === "end") {
      data = { status: "ended", updatedAt: now };

    } else if (action === "missed") {
      if (userId !== row.callerId || row.status !== "ringing") {
        return fail("Cannot mark this call missed", 403, "FORBIDDEN");
      }
      data = { status: "missed", updatedAt: now };

    } else if (action === "set-offer") {
      if (userId !== row.callerId || row.status !== "ringing") {
        return fail("Cannot update offer", 403, "FORBIDDEN");
      }
      const offer = String(body.offer || "");
      if (!offer || offer.length > MAX_SIGNAL_LENGTH) return fail("Invalid offer");
      data = { offer, updatedAt: now };

    } else if (action === "add-candidate") {
      if (row.status !== "ringing" && row.status !== "accepted") {
        return fail("Call is not accepting ICE candidates", 409, "CALL_FINISHED");
      }
      const candidate = body.candidate;
      if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
        return fail("Invalid ICE candidate");
      }
      const field = userId === row.callerId ? "callerCandidates" : "calleeCandidates";
      let candidates;
      try { candidates = JSON.parse(row[field] || "[]"); }
      catch (_) { candidates = []; }
      if (!Array.isArray(candidates)) candidates = [];
      if (candidates.length >= MAX_CANDIDATES) return fail("Too many ICE candidates", 413, "SIGNAL_LIMIT");
      const candidateJson = JSON.stringify(candidate);
      if (candidateJson.length > 4096) return fail("ICE candidate is too large", 413, "SIGNAL_LIMIT");
      candidates.push(candidate);
      data = { [field]: JSON.stringify(candidates), updatedAt: now };

    } else {
      return fail("Unknown action");
    }

    const updated = await db.updateRow({ databaseId, tableId, rowId: callId, data });
    return res.json({ success: true, call: updated });

  } catch (err) {
    error(err);
    log("RELAY CALLS ERROR: " + JSON.stringify({
      message: err.message,
      code: err.code,
      type: err.type,
      name: err.name
    }));
    return res.json({
      success: false,
      error: "CALL_OPERATION_FAILED",
      message: err.message || "Call operation failed"
    }, err.code === 401 ? 401 : 500);
  }
};
