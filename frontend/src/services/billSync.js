import { historyApi, getGuestToken, isOnline } from "../api/history.js";
import {
  saveLocalBill, getLocalBill, getPendingBills,
  markBillSynced, markBillSyncFailed,
} from "../storage/billStore.js";

export const BILL_SYNC_EVENT = "splitmate:bill-sync";
let activeSync = null;

export function notifyBillSync() {
  window.dispatchEvent(new Event(BILL_SYNC_EVENT));
}

function sameGuest(guestToken) {
  try { return getGuestToken() === guestToken; }
  catch { return false; }
}

// Web Locks prevent simultaneous sync/delete operations across compatible tabs.
// Server idempotency remains the primary protection against duplicate POSTs.
export function withBillSyncLock(guestToken, task) {
  if (navigator.locks?.request) {
    return navigator.locks.request("splitmate-bill-sync:" + guestToken, task);
  }
  return task();
}

function permanentError(error) {
  return [400, 401, 403, 409, 413, 422].includes(error?.status) ||
    error?.code === "CLIENT_ID_NOT_CONFIRMED";
}

async function syncOne(guestToken, clientId) {
  if (!isOnline() || !sameGuest(guestToken)) return;
  const record = await getLocalBill(guestToken, clientId);
  if (!record || record.syncStatus !== "pending" || !sameGuest(guestToken) || !isOnline()) return;
  try {
    const bill = await historyApi.create(record.payload);
    // Do not accept an old backend that ignores clientId. Stop automatic retries.
    if (!bill?.id || bill.clientId !== clientId) {
      const error = new Error("Server did not confirm the client ID. Update your backend before retrying.");
      error.code = "CLIENT_ID_NOT_CONFIRMED";
      throw error;
    }
    // The request used the original guest; its result belongs to that guest only.
    await markBillSynced(guestToken, clientId, bill);
  } catch (error) {
    await markBillSyncFailed(guestToken, clientId, error?.message, permanentError(error));
  } finally {
    if (sameGuest(guestToken)) notifyBillSync();
  }
}

export function syncPendingBills() {
  if (activeSync) return activeSync;
  if (!isOnline()) return Promise.resolve();
  const guestToken = getGuestToken();
  activeSync = withBillSyncLock(guestToken, async () => {
    if (!sameGuest(guestToken)) return;
    const pending = await getPendingBills(guestToken);
    for (const record of pending) {
      if (!isOnline() || !sameGuest(guestToken)) break;
      await syncOne(guestToken, record.clientId);
    }
  }).finally(() => { activeSync = null; });
  return activeSync;
}

export async function saveBillOfflineFirst(payload) {
  const guestToken = getGuestToken();
  const record = await saveLocalBill(guestToken, payload);
  if (sameGuest(guestToken)) {
    notifyBillSync();
    if (isOnline() && record.syncStatus === "pending") {
      syncPendingBills().catch((error) => console.warn("Bill sync deferred:", error));
    }
  }
  return record;
}

export function findLocalBill(clientId) {
  return getLocalBill(getGuestToken(), clientId);
}

export function startBillSync() {
  let stopped = false;
  const run = () => {
    if (!stopped && isOnline()) {
      Promise.resolve().then(syncPendingBills).catch((error) => {
        console.warn("Bill sync deferred:", error);
      });
    }
  };
  const visible = () => { if (document.visibilityState === "visible") run(); };
  window.addEventListener("online", run);
  document.addEventListener("visibilitychange", visible);
  const timer = setInterval(visible, 60000);
  run();
  return () => {
    stopped = true;
    clearInterval(timer);
    window.removeEventListener("online", run);
    document.removeEventListener("visibilitychange", visible);
  };
}
