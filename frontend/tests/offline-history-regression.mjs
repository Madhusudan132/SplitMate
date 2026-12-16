// Run with: node --experimental-vm-modules --test tests/offline-history-regression.mjs
// No external packages required. This isolates merge and service behavior from
// the network and database. Browser testing of the real IndexedDB is separate.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";

const guest = "a".repeat(64);
const otherGuest = "b".repeat(64);
const clientId = "b6f4ec4c-a667-4c9e-86ce-d424601197c9";
const backendId = "600eaaa1-a24a-4a7a-ac82-c4a477d0354c";
const payload = {
  clientId, title: "Dinner", grandTotal: 63000,
  friends: [{ id: "1", name: "A", share: 31500 }, { id: "2", name: "B", share: 31500 }],
  payments: { "1": 63000, "2": 0 },
  transfers: [{ fromId: "2", toId: "1", amount: 31500, status: "pending" }],
};
const record = { guestToken: guest, clientId, serverId: null, payload, serverBill: null,
  syncStatus: "pending", createdAt: "2026-12-16T10:00:00Z" };
const server = { ...payload, id: backendId, createdAt: record.createdAt };
const initial = () => ({ guestToken: guest, records: [], summaries: [], detailIds: [], complete: false, revision: 0 });

async function setup(snapshot = initial()) {
  let token = guest;
  let online = true;
  let getError = null;
  let listError = null;
  let postResult = server;
  let postCalls = 0;
  let deleteCalls = 0;
  const details = new Map();
  const ctx = vm.createContext({
    console, navigator: { get onLine() { return online; } },
    window: { dispatchEvent() {} }, Event,
    document: { visibilityState: "visible" },
    setInterval, clearInterval,
  });

  const src = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  function mock(exports) {
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [k, v] of Object.entries(exports)) this.setExport(k, v);
    }, { context: ctx });
  }
  // Use the actual summarizeBill implementation, with a mocked unused idb import.
  const storageSource = new vm.SourceTextModule(src("../src/storage/billStore.js"), { context: ctx });
  await storageSource.link(() => mock({ openDB() { throw Error("Not an IndexedDB test"); } }));
  await storageSource.evaluate();
  const summarize = storageSource.namespace.summarizeBill;

  const api = mock({
    getGuestToken: () => token,
    isOnline: () => online,
    historyApi: {
      list: async () => {
        if (listError) throw listError;
        return { bills: [summarize(server)] };
      },
      get: async () => {
        if (getError) throw getError;
        return server;
      },
      create: async () => { postCalls++; return postResult; },
      delete: async () => { deleteCalls++; },
    },
  });
  const store = mock({
    summarizeBill: summarize,
    readHistorySnapshot: async (t) => t === guest ? snapshot : { ...initial(), guestToken: t },
    replaceServerHistory: async (t, summaries, revision) => {
      if (t !== guest || snapshot.revision !== revision) return false;
      snapshot = { ...snapshot, summaries, complete: true, revision: revision + 1 };
      return true;
    },
    getCachedBill: async (t, id) => details.get(t + id) || null,
    getLocalBill: async (t, id) => snapshot.records.find((r) => r.guestToken === t && r.clientId === id),
    getPendingBills: async (t) => snapshot.records.filter((r) => r.guestToken === t && r.syncStatus === "pending"),
    saveLocalBill: async (t, p) => ({ ...record, guestToken: t, payload: p }),
    markBillSynced: async (t, id, bill) => {
      snapshot = { ...snapshot, records: snapshot.records.map((r) =>
        r.guestToken === t && r.clientId === id ? { ...r, serverId: bill.id, serverBill: bill, syncStatus: "synced" } : r) };
    },
    markBillSyncFailed: async (t, id, message, permanent) => {
      snapshot = { ...snapshot, records: snapshot.records.map((r) =>
        r.guestToken === t && r.clientId === id ? { ...r, syncStatus: permanent ? "failed" : "pending", lastSyncError: message } : r) };
    },
    cacheServerBill: async (t, bill) => { details.set(t + bill.id, bill); return true; },
    removeCachedBill: async (t, id) => {
      details.delete(t + id);
      snapshot = { ...snapshot, summaries: snapshot.summaries.filter((b) => b.id !== id) };
    },
  });
  const sync = new vm.SourceTextModule(src("../src/services/billSync.js"), { context: ctx });
  await sync.link((name) => name.includes("/api/") ? api : store);
  await sync.evaluate();
  const service = new vm.SourceTextModule(src("../src/services/billHistoryService.js"), { context: ctx });
  await service.link((name) => name.includes("/api/") ? api : name.includes("billStore") ? store : sync);
  await service.evaluate();
  return {
    s: service.namespace, sync: sync.namespace, summarize, details,
    setOnline: (value) => { online = value; },
    setGuest: (value) => { token = value; },
    setGetError: (value) => { getError = value; },
    setPost: (value) => { postResult = value; },
    getSnapshot: () => snapshot,
    getPosts: () => postCalls,
    getDeletes: () => deleteCalls,
  };
}

test("offline local bill is listed and can be read without server access", async () => {
  const f = await setup({ ...initial(), records: [record] });
  f.setOnline(false);
  const result = await f.s.readLocalHistory();
  assert.equal(result.bills.length, 1);
  assert.equal(result.bills[0].grandTotal, 63000);
  assert.equal(result.bills[0].syncStatus, "pending");
  const d = await f.s.getHistoryBill(result.bills[0].id);
  assert.equal(d.bill.title, payload.title);
  assert.equal(d.readOnly, true);
});

test("matching server/client IDs produce one history row", async () => {
  const f = await setup({ ...initial(), records: [record] });
  const result = await f.s.refreshHistory();
  assert.equal(result.bills.length, 1);
  assert.equal(result.bills[0].id, backendId);
  assert.equal(result.bills[0].localRouteId, "local-" + clientId);
});

test("synced outbox cannot revive a bill missing from a refreshed list", async () => {
  const f = await setup();
  const result = f.s.mergeHistory({ ...initial(), complete: true,
    records: [{ ...record, syncStatus: "synced", serverId: backendId, serverBill: server }] });
  assert.equal(result.length, 0);
});

test("legacy synced record remains available before the first server list", async () => {
  const f = await setup();
  const result = f.s.mergeHistory({ ...initial(), records: [
    { ...record, syncStatus: "synced", serverId: backendId, serverBill: server }] });
  assert.equal(result[0].id, backendId);
});

test("fresh detail permits online writes; offline and timeout snapshots do not", async () => {
  const f = await setup();
  const a = await f.s.getHistoryBill(backendId);
  assert.equal(a.readOnly, false);
  f.setOnline(false);
  const b = await f.s.getHistoryBill(backendId);
  assert.equal(b.readOnly, true);
  f.setOnline(true);
  f.setGetError(Object.assign(new Error("Timeout"), { code: "TIMEOUT" }));
  assert.equal((await f.s.getHistoryBill(backendId)).readOnly, true);
});

test("server 404 is not replaced with stale cached details", async () => {
  const f = await setup();
  await f.s.getHistoryBill(backendId);
  f.setGetError(Object.assign(new Error("Missing"), { status: 404 }));
  await assert.rejects(f.s.getHistoryBill(backendId), /Missing/);
  assert.equal(f.details.has(guest + backendId), false);
});

test("different guest cannot see a prior guest's cached data", async () => {
  const f = await setup({ ...initial(), records: [record] });
  await f.s.getHistoryBill(backendId);
  f.setGuest(otherGuest);
  f.setOnline(false);
  assert.equal((await f.s.readLocalHistory()).bills.length, 0);
  await assert.rejects(f.s.getHistoryBill(backendId), /not stored/);
});

test("old backend response stops automatic sync rather than retrying blindly", async () => {
  const f = await setup({ ...initial(), records: [record] });
  f.setPost({ ...server, clientId: null });
  await f.sync.syncPendingBills();
  await f.sync.syncPendingBills();
  assert.equal(f.getSnapshot().records[0].syncStatus, "failed");
  assert.equal(f.getPosts(), 1);
});

test("successful sync records the server ID and does not resend", async () => {
  const f = await setup({ ...initial(), records: [record] });
  await f.sync.syncPendingBills();
  await f.sync.syncPendingBills();
  assert.equal(f.getSnapshot().records[0].syncStatus, "synced");
  assert.equal(f.getSnapshot().records[0].serverId, backendId);
  assert.equal(f.getPosts(), 1);
});

test("deletion is blocked for an unacknowledged create request", async () => {
  const f = await setup({ ...initial(), records: [record] });
  await assert.rejects(f.s.deleteHistoryBill({ ...server, syncStatus: "synced" }), /Wait until/);
  assert.equal(f.getDeletes(), 0);
});
