import { historyApi, getGuestToken, isOnline } from "../api/history.js";
import {
  summarizeBill, readHistorySnapshot, replaceServerHistory,
  getCachedBill, getLocalBill, cacheServerBill, removeCachedBill,
} from "../storage/billStore.js";
import { withBillSyncLock, notifyBillSync } from "./billSync.js";

export const GUEST_STORAGE_KEY = "splitmate_guest_token";
const LOCAL_PREFIX = "local-";

export function assertGuest(guestToken) {
  if (getGuestToken() !== guestToken) {
    throw new Error("Your guest session changed. Reload SplitMate.");
  }
}

function isDetail(bill) {
  return Boolean(bill?.id && Array.isArray(bill.friends) &&
    Array.isArray(bill.transfers) && bill.payments &&
    typeof bill.payments === "object");
}

function temporary(error) {
  return ["OFFLINE", "TIMEOUT", "NETWORK_ERROR", "SERVER_ERROR", "RATE_LIMIT",
    "INVALID_RESPONSE"].includes(error?.code) || error?.status >= 500;
}

function localDetail(record) {
  if (record.syncStatus === "synced" && isDetail(record.serverBill)) {
    return record.serverBill;
  }
  return {
    ...record.payload,
    id: LOCAL_PREFIX + record.clientId,
    clientId: record.clientId,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

// Pure merge: server summaries take precedence over locally saved copies.
export function mergeHistory(snapshot) {
  const records = snapshot.records || [];
  const detailIds = new Set(snapshot.detailIds || []);
  const result = new Map();
  const representedClients = new Set();
  const recordByClient = new Map(records.map((record) => [record.clientId, record]));
  for (const bill of snapshot.summaries || []) {
    if (bill?.id == null) continue;
    const id = String(bill.id);
    if (result.has(id) || (bill.clientId && representedClients.has(bill.clientId))) continue;
    const record = recordByClient.get(bill.clientId);
    result.set(id, {
      ...bill,
      id,
      syncStatus: record && record.syncStatus !== "synced" ? record.syncStatus : "synced",
      hasLocalDetails: detailIds.has(id) || Boolean(record?.syncStatus === "synced" && isDetail(record.serverBill)),
      localRouteId: record && record.syncStatus !== "synced" ? LOCAL_PREFIX + record.clientId : null,
    });
    if (bill.clientId) representedClients.add(bill.clientId);
  }
  for (const record of records) {
    if (representedClients.has(record.clientId) ||
        (record.serverId && result.has(String(record.serverId)))) continue;
    // A successful server list controls membership. Do not revive deleted or
    // older (outside the server's list limit) synced rows from the v1 outbox.
    if (record.syncStatus === "synced" && snapshot.complete) continue;
    if (record.syncStatus === "synced" && !isDetail(record.serverBill)) continue;
    const detail = localDetail(record);
    result.set(String(detail.id), {
      ...summarizeBill(detail),
      syncStatus: record.syncStatus,
      hasLocalDetails: true,
    });
    representedClients.add(record.clientId);
  }
  return [...result.values()].sort((a, b) =>
    String(b.createdAt || "").localeCompare(String(a.createdAt || ""))
  );
}

export async function readLocalHistory(guestToken = getGuestToken()) {
  const snapshot = await readHistorySnapshot(guestToken);
  assertGuest(guestToken);
  return {
    bills: mergeHistory(snapshot),
    complete: snapshot.complete,
    fetchedAt: snapshot.fetchedAt,
    revision: snapshot.revision,
  };
}

export async function refreshHistory(guestToken = getGuestToken()) {
  let before;
  try { before = await readHistorySnapshot(guestToken); }
  catch { before = null; }
  assertGuest(guestToken);
  const response = await historyApi.list();
  assertGuest(guestToken);
  if (!Array.isArray(response?.bills) || response.bills.some((bill) => !bill?.id)) {
    throw new Error("The server returned an invalid bill list.");
  }
  try {
    if (!before) throw new Error("Local storage unavailable.");
    const committed = await replaceServerHistory(guestToken, response.bills, before.revision);
    const snapshot = await readHistorySnapshot(guestToken);
    assertGuest(guestToken);
    return {
      bills: mergeHistory(snapshot),
      fresh: committed && isOnline(),
      warning: committed ? "" : "Bill history changed while refreshing. Refresh again for the latest list.",
    };
  } catch (error) {
    assertGuest(guestToken);
    return {
      bills: mergeHistory({ summaries: response.bills, records: before?.records || [],
        detailIds: before?.detailIds || [], complete: true }),
      fresh: isOnline(),
      warning: "Online bills loaded, but this device could not update its offline cache.",
    };
  }
}

export async function getHistoryBill(routeId, guestToken = getGuestToken()) {
  routeId = String(routeId);
  let snapshot = null;
  try { snapshot = await readHistorySnapshot(guestToken); } catch { /* online reads still work */ }
  assertGuest(guestToken);
  let record = null;
  let serverId = routeId;
  if (routeId.startsWith(LOCAL_PREFIX)) {
    record = await getLocalBill(guestToken, routeId.slice(LOCAL_PREFIX.length));
    assertGuest(guestToken);
    if (!record) throw new Error("This local bill is no longer available.");
    serverId = record.serverId ||
      snapshot?.summaries.find((bill) => bill.clientId === record.clientId)?.id;
    if (record.syncStatus !== "synced") {
      return { bill: localDetail(record), readOnly: true, syncStatus: record.syncStatus,
        warning: record.syncStatus === "failed" ? record.lastSyncError : "" };
    }
    if (!serverId) throw new Error("This bill has no confirmed server ID.");
  } else {
    record = snapshot?.records.find((item) => String(item.serverId) === routeId ||
      snapshot.summaries.some((bill) => String(bill.id) === routeId && bill.clientId &&
        bill.clientId === item.clientId));
  }
  const pending = record && record.syncStatus !== "synced";
  const syncStatus = pending ? record.syncStatus : "synced";

  async function cached() {
    let bill = null;
    try { bill = await getCachedBill(guestToken, serverId); } catch { /* unavailable */ }
    assertGuest(guestToken);
    if (!isDetail(bill) && record?.syncStatus === "synced") {
      bill = record.serverBill;
    }
    if (snapshot?.complete && !snapshot.summaries.some((summary) => String(summary.id) === String(serverId))) {
      return null;
    }
    return isDetail(bill) ? { bill, readOnly: true, syncStatus } : null;
  }

  if (!isOnline()) {
    const result = await cached();
    if (result) return result;
    throw new Error("Bill details are not stored on this device yet. Open this bill online once.");
  }

  try {
    assertGuest(guestToken);
    const bill = await historyApi.get(serverId);
    assertGuest(guestToken);
    if (!isDetail(bill) || String(bill.id) !== String(serverId)) {
      throw new Error("The server returned invalid bill details.");
    }
    let changed = false;
    try {
      const saved = await cacheServerBill(guestToken, bill, snapshot?.revision ?? null);
      changed = !saved;
    } catch { /* cache problems must not block successful online reads */ }
    assertGuest(guestToken);
    return { bill, readOnly: Boolean(pending || changed || !isOnline()), syncStatus };
  } catch (error) {
    assertGuest(guestToken);
    if (error?.status === 404 || error?.status === 403) {
      try { await removeCachedBill(guestToken, serverId); } catch { /* report API error */ }
      throw error;
    }
    if (temporary(error)) {
      const result = await cached();
      if (result) return { ...result, warning: "Server unavailable. Showing a saved copy." };
    }
    throw error;
  }
}

// Cache the authoritative PATCH response, never an optimistic payment update.
async function rememberUpdatedBill(guestToken, bill) {
  assertGuest(guestToken);
  if (!isDetail(bill)) throw new Error("The server returned invalid bill details. Refresh before making changes.");
  try {
    await cacheServerBill(guestToken, bill);
    assertGuest(guestToken);
    return true;
  } catch {
    assertGuest(guestToken);
    return false;
  }
}

// Serialize writes with sync and deletion on browsers supporting Web Locks.
export function mutateHistoryBill(guestToken, action) {
  return withBillSyncLock(guestToken, async () => {
    assertGuest(guestToken);
    if (!isOnline()) throw new Error("Reconnect and refresh before making changes.");
    const bill = await action();
    assertGuest(guestToken);
    const cached = await rememberUpdatedBill(guestToken, bill);
    return { bill, cached };
  });
}

export async function deleteHistoryBill(bill, guestToken = getGuestToken()) {
  return withBillSyncLock(guestToken, async () => {
    assertGuest(guestToken);
    if (!isOnline() || String(bill.id).startsWith(LOCAL_PREFIX) || bill.syncStatus !== "synced") {
      throw new Error("Only synchronized bills can be deleted while online.");
    }
    // Recheck pending records under the same lock as synchronization.
    const snapshot = await readHistorySnapshot(guestToken);
    assertGuest(guestToken);
    if (snapshot.records.some((record) => record.syncStatus !== "synced" &&
      (record.serverId === String(bill.id) || (bill.clientId && record.clientId === bill.clientId)))) {
      throw new Error("Wait until synchronization has finished before deleting this bill.");
    }
    try {
      await historyApi.delete(bill.id);
    } catch (error) {
      if (error?.status !== 404) throw error;
    }
    let cacheCleared = true;
    try { await removeCachedBill(guestToken, bill.id); }
    catch { cacheCleared = false; }
    assertGuest(guestToken);
    notifyBillSync();
    return { cacheCleared };
  });
}
