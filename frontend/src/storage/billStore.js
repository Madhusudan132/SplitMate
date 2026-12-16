import { openDB } from "idb";

// Preserve the version 1 outbox and its compound guest/client key.
const DB_NAME = "splitmate-offline";
const DB_VERSION = 2;
const BILLS = "bills";
const HISTORY = "history";
const DETAILS = "billDetails";
let dbPromise;

function database() {
  if (!dbPromise) {
    dbPromise = openDB(DB_NAME, DB_VERSION, {
      upgrade(db, oldVersion) {
        if (oldVersion < 1) {
          const store = db.createObjectStore(BILLS, {
            keyPath: ["guestToken", "clientId"],
          });
          store.createIndex("guestToken", "guestToken");
          store.createIndex("guestSyncStatus", ["guestToken", "syncStatus"]);
        }
        if (oldVersion < 2) {
          db.createObjectStore(HISTORY, { keyPath: "guestToken" });
          db.createObjectStore(DETAILS, {
            keyPath: ["guestToken", "serverId"],
          });
        }
      },
      blocking() {
        const previous = dbPromise;
        dbPromise = null;
        previous?.then((db) => db.close()).catch(() => {});
      },
      terminated() {
        dbPromise = null;
      },
    }).catch((error) => {
      dbPromise = null;
      throw error;
    });
  }
  return dbPromise;
}

function validateGuest(guestToken) {
  if (!/^[a-f0-9]{64}$/.test(guestToken || "")) {
    throw new Error("Invalid guest session.");
  }
}

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function validateClient(clientId) {
  if (typeof clientId !== "string" || !uuidPattern.test(clientId)) {
    throw new Error("Invalid local bill ID.");
  }
}

function emptyHistory(guestToken) {
  return { guestToken, summaries: [], complete: false, revision: 0, fetchedAt: null };
}

export function summarizeBill(bill) {
  const friends = Array.isArray(bill.friends) ? bill.friends : [];
  const transfers = Array.isArray(bill.transfers) ? bill.transfers : [];
  return {
    id: String(bill.id),
    clientId: bill.clientId ?? null,
    title: bill.title,
    grandTotal: bill.grandTotal,
    friendCount: friends.length,
    friendNames: friends.map((friend) => friend.name),
    isSettled: transfers.every((t) =>
      t.status ? t.status === "confirmed" : t.paid === true
    ),
    createdAt: bill.createdAt,
    updatedAt: bill.updatedAt,
  };
}

function sameBill(a, b) {
  return String(a.id) === String(b.id) ||
    Boolean(a.clientId && b.clientId && a.clientId === b.clientId);
}

function upsertSummary(state, bill) {
  const summary = summarizeBill(bill);
  return {
    ...state,
    revision: state.revision + 1,
    summaries: [summary, ...state.summaries.filter((item) => !sameBill(item, summary))],
  };
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export async function saveLocalBill(guestToken, payload) {
  validateGuest(guestToken);
  validateClient(payload?.clientId);
  const db = await database();
  const tx = db.transaction(BILLS, "readwrite");
  const existing = await tx.store.get([guestToken, payload.clientId]);
  if (existing) {
    await tx.done;
    if (JSON.stringify(canonical(existing.payload)) !== JSON.stringify(canonical(payload))) {
      throw new Error("This bill ID already belongs to a different locally saved bill.");
    }
    return existing;
  }
  const now = new Date().toISOString();
  const record = {
    guestToken,
    clientId: payload.clientId,
    serverId: null,
    payload: structuredClone(payload),
    serverBill: null,
    syncStatus: "pending",
    syncAttempts: 0,
    lastSyncError: null,
    createdAt: now,
    updatedAt: now,
    syncedAt: null,
  };
  await tx.store.add(record);
  await tx.done;
  return record;
}

export async function getLocalBill(guestToken, clientId) {
  validateGuest(guestToken);
  validateClient(clientId);
  return (await database()).get(BILLS, [guestToken, clientId]);
}

export async function getLocalBills(guestToken) {
  validateGuest(guestToken);
  const records = await (await database()).getAllFromIndex(BILLS, "guestToken", guestToken);
  return records.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export async function getPendingBills(guestToken) {
  validateGuest(guestToken);
  return (await database()).getAllFromIndex(BILLS, "guestSyncStatus", [guestToken, "pending"]);
}

export async function markBillSynced(guestToken, clientId, bill) {
  validateGuest(guestToken);
  validateClient(clientId);
  if (!bill?.id || bill.clientId !== clientId) {
    throw new Error("Server did not confirm the original client bill ID.");
  }
  const db = await database();
  const tx = db.transaction([BILLS, HISTORY, DETAILS], "readwrite");
  const outbox = tx.objectStore(BILLS);
  const record = await outbox.get([guestToken, clientId]);
  if (!record || record.syncStatus === "synced") {
    await tx.done;
    return record;
  }
  const now = new Date().toISOString();
  const next = {
    ...record,
    serverId: String(bill.id),
    serverBill: bill,
    syncStatus: "synced",
    lastSyncError: null,
    updatedAt: now,
    syncedAt: now,
  };
  const history = tx.objectStore(HISTORY);
  const state = (await history.get(guestToken)) || emptyHistory(guestToken);
  await outbox.put(next);
  await tx.objectStore(DETAILS).put({ guestToken, serverId: String(bill.id), bill });
  await history.put(upsertSummary(state, bill));
  await tx.done;
  return next;
}

export async function markBillSyncFailed(guestToken, clientId, message, permanent = false) {
  validateGuest(guestToken);
  validateClient(clientId);
  const tx = (await database()).transaction(BILLS, "readwrite");
  const record = await tx.store.get([guestToken, clientId]);
  if (!record || record.syncStatus === "synced") {
    await tx.done;
    return record;
  }
  const next = {
    ...record,
    syncStatus: permanent ? "failed" : "pending",
    syncAttempts: (record.syncAttempts || 0) + 1,
    lastSyncError: String(message || "Synchronization failed."),
    updatedAt: new Date().toISOString(),
  };
  await tx.store.put(next);
  await tx.done;
  return next;
}

// Read both sources in one transaction to avoid a bill disappearing midway through sync.
export async function readHistorySnapshot(guestToken) {
  validateGuest(guestToken);
  const tx = (await database()).transaction([BILLS, HISTORY, DETAILS], "readonly");
  const state = (await tx.objectStore(HISTORY).get(guestToken)) || emptyHistory(guestToken);
  const records = await tx.objectStore(BILLS).index("guestToken").getAll(guestToken);
  const keys = await tx.objectStore(DETAILS).getAllKeys(
    IDBKeyRange.bound([guestToken, ""], [guestToken, "\uffff"])
  );
  await tx.done;
  return { ...state, records, detailIds: keys.map((key) => key[1]) };
}

// Reject a list response if another operation updated the cache during the request.
export async function replaceServerHistory(guestToken, summaries, expectedRevision) {
  validateGuest(guestToken);
  const tx = (await database()).transaction(HISTORY, "readwrite");
  const state = (await tx.store.get(guestToken)) || emptyHistory(guestToken);
  if (state.revision !== expectedRevision) {
    await tx.done;
    return false;
  }
  await tx.store.put({
    ...state,
    summaries,
    complete: true,
    revision: state.revision + 1,
    fetchedAt: new Date().toISOString(),
  });
  await tx.done;
  return true;
}

export async function getCachedBill(guestToken, serverId) {
  validateGuest(guestToken);
  const entry = await (await database()).get(DETAILS, [guestToken, String(serverId)]);
  return entry?.bill ?? null;
}

export async function cacheServerBill(guestToken, bill, expectedRevision = null) {
  validateGuest(guestToken);
  if (!bill?.id) throw new Error("Invalid server bill.");
  const tx = (await database()).transaction([HISTORY, DETAILS], "readwrite");
  const history = tx.objectStore(HISTORY);
  const state = (await history.get(guestToken)) || emptyHistory(guestToken);
  if (expectedRevision !== null && state.revision !== expectedRevision) {
    await tx.done;
    return false;
  }
  await tx.objectStore(DETAILS).put({ guestToken, serverId: String(bill.id), bill });
  await history.put(upsertSummary(state, bill));
  await tx.done;
  return true;
}

// Never delete pending/failed outbox entries as a side effect of cache cleanup.
export async function removeCachedBill(guestToken, serverId) {
  validateGuest(guestToken);
  serverId = String(serverId);
  const tx = (await database()).transaction([HISTORY, DETAILS, BILLS], "readwrite");
  const history = tx.objectStore(HISTORY);
  const state = (await history.get(guestToken)) || emptyHistory(guestToken);
  await history.put({
    ...state,
    revision: state.revision + 1,
    summaries: state.summaries.filter((bill) => String(bill.id) !== serverId),
  });
  await tx.objectStore(DETAILS).delete([guestToken, serverId]);
  const outbox = tx.objectStore(BILLS);
  const records = await outbox.index("guestToken").getAll(guestToken);
  for (const record of records) {
    if (record.syncStatus === "synced" && String(record.serverId) === serverId) {
      await outbox.delete([guestToken, record.clientId]);
    }
  }
  await tx.done;
}
