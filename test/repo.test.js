"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Util = require("../addon/content/lib/util.js");
const Merge = require("../addon/content/lib/merge.js");
const Repo = require("../addon/content/lib/repo.js");
const {
  makeItem,
  makeAttachment,
  makeCollection,
  makeSearch,
  MemoryStore,
  MemoryLocal,
  recordChoice
} = require("./helpers.js");

const PREFIX = "zotero-multisync";
const PREFIX_B1 = "backups/b1";
const PREFIX_B2 = "backups/b2";

function cloneStore(store) {
  const copy = new MemoryStore();
  for (const [key, entry] of store.data.entries()) {
    copy.data.set(key, {
      bytes: Uint8Array.from(entry.bytes),
      etag: entry.etag
    });
  }
  copy.counter = store.counter;
  return copy;
}

function makeRepos(store, prefix = PREFIX, name = "primary") {
  return new Repo.RemoteRepo({ store, prefix, name });
}

function makeLocalA() {
  const local = new MemoryLocal();
  local.setObject("collection", "COLL0001", makeCollection("COLL0001", "Reading list"));
  local.setObject("search", "SRCH0001", makeSearch("SRCH0001", "Recent"));
  local.setObject("setting", "tagColors", { value: { urgent: "#ff0000" } });
  local.setObject("item", "ITEM0001", makeItem("ITEM0001", "Paper A", {
    collections: ["COLL0001"]
  }));
  local.setObject("item", "ATTACH01", makeAttachment("ATTACH01", "ITEM0001", "paper-a.pdf"));
  local.setFile("ATTACH01", Buffer.from("PDF-A-v1"), { filename: "paper-a.pdf" });
  return local;
}

test("syncAll: initial push, pull to second device, one-way backups, edits and deletions", async () => {
  const primaryStore = new MemoryStore();
  const backup1Store = new MemoryStore();
  const backup2Store = new MemoryStore();
  const primaryRepo = makeRepos(primaryStore, PREFIX, "primary");
  const backup1Repo = makeRepos(backup1Store, PREFIX_B1, "backup-1");
  const backup2Repo = makeRepos(backup2Store, PREFIX_B2, "backup-2");

  const localA = makeLocalA();
  const resA1 = await Repo.syncAll({
    local: localA,
    primaryRepo,
    backupRepos: [backup1Repo, backup2Repo],
    state: { base: Merge.emptyBase() },
    deviceId: "device-a",
    conflictResolver: async () => { throw new Error("unexpected conflict"); },
    now: "2026-06-01T00:00:00.000Z"
  });

  assert.equal(resA1.primary.changed, true);
  assert.equal(resA1.primary.generation, 1);
  assert.equal(resA1.primary.uploadedFiles.length, 1);
  assert.equal(resA1.backups.length, 2);
  for (const b of resA1.backups) {
    assert.equal(b.changed, true);
    assert.equal(b.uploadedFiles, 1);
  }

  const manifestA = JSON.parse(Util.utf8Decode((await primaryStore.get(`${PREFIX}/manifest.prop`)).bytes));
  assert.equal(manifestA.format, Repo.MANIFEST_FORMAT);
  assert.equal(manifestA.generation, 1);
  assert.equal(manifestA.writer, "device-a");
  assert.ok(manifestA.objects.item.ITEM0001);
  assert.ok(manifestA.objects.item.ATTACH01);
  assert.ok(manifestA.objects.collection.COLL0001);
  assert.ok(manifestA.objects.search.SRCH0001);
  assert.deepEqual(manifestA.objects.setting.tagColors.data, { value: { urgent: "#ff0000" } });
  assert.equal(manifestA.files.ATTACH01.filename, "paper-a.pdf");
  const primaryBlob = await primaryStore.get(`${PREFIX}/files/ATTACH01.zip`);
  assert.equal(Buffer.from(primaryBlob.bytes).toString(), "PDF-A-v1");

  for (const [store, prefix] of [[backup1Store, PREFIX_B1], [backup2Store, PREFIX_B2]]) {
    const backupManifest = JSON.parse(Util.utf8Decode((await store.get(`${prefix}/manifest.prop`)).bytes));
    assert.equal(backupManifest.contentHash, manifestA.contentHash);
    const backupBlob = await store.get(`${prefix}/files/ATTACH01.zip`);
    assert.equal(Buffer.from(backupBlob.bytes).toString(), "PDF-A-v1");
  }

  // Second device starts empty and pulls everything from primary.
  const localB = new MemoryLocal();
  const resB1 = await Repo.syncAll({
    local: localB,
    primaryRepo,
    backupRepos: [backup1Repo, backup2Repo],
    state: { base: Merge.emptyBase() },
    deviceId: "device-b",
    conflictResolver: async () => { throw new Error("unexpected conflict"); },
    now: "2026-06-01T01:00:00.000Z"
  });
  assert.equal(resB1.primary.changed, false);
  assert.equal(resB1.primary.downloadedFiles.includes("ATTACH01"), true);
  assert.equal(resB1.backups.every(b => b.skipped), true);
  assert.equal(localB.objects.item.ITEM0001.title, "Paper A");
  assert.equal(localB.objects.collection.COLL0001.name, "Reading list");
  assert.equal(localB.objects.search.SRCH0001.name, "Recent");
  assert.deepEqual(localB.objects.setting.tagColors.value, { urgent: "#ff0000" });
  assert.equal(Buffer.from(localB.files.get("ATTACH01").bytes).toString(), "PDF-A-v1");

  // Device B edits the item; primary and backups update.
  localB.setObject("item", "ITEM0001", makeItem("ITEM0001", "Paper A (edited on B)", {
    collections: ["COLL0001"],
    dateModified: "2026-06-02T00:00:00Z"
  }));
  const resB2 = await Repo.syncAll({
    local: localB,
    primaryRepo,
    backupRepos: [backup1Repo, backup2Repo],
    state: { base: resB1.base },
    deviceId: "device-b",
    conflictResolver: async () => { throw new Error("unexpected conflict"); },
    now: "2026-06-02T00:00:00.000Z"
  });
  assert.equal(resB2.primary.changed, true);
  assert.equal(resB2.primary.generation, 2);
  assert.equal(resB2.backups.every(b => b.changed && b.uploadedFiles === 0), true);
  const manifestB = JSON.parse(Util.utf8Decode((await primaryStore.get(`${PREFIX}/manifest.prop`)).bytes));
  assert.equal(manifestB.objects.item.ITEM0001.data.title, "Paper A (edited on B)");
  const backupManifestB = JSON.parse(Util.utf8Decode((await backup1Store.get(`${PREFIX_B1}/manifest.prop`)).bytes));
  assert.equal(backupManifestB.contentHash, manifestB.contentHash);

  // Device A pulls B's edit without pushing a new manifest.
  const resA2 = await Repo.syncAll({
    local: localA,
    primaryRepo,
    backupRepos: [backup1Repo, backup2Repo],
    state: { base: resA1.base },
    deviceId: "device-a",
    conflictResolver: async () => { throw new Error("unexpected conflict"); },
    now: "2026-06-02T01:00:00.000Z"
  });
  assert.equal(resA2.primary.changed, false);
  assert.equal(localA.objects.item.ITEM0001.title, "Paper A (edited on B)");
  assert.equal(resA2.backups.every(b => b.skipped), true);

  // Device B deletes the item and its attachment.
  localB.removeObject("item", "ITEM0001");
  localB.removeObject("item", "ATTACH01");
  localB.files.delete("ATTACH01");
  const resB3 = await Repo.syncAll({
    local: localB,
    primaryRepo,
    backupRepos: [backup1Repo, backup2Repo],
    state: { base: resB2.base },
    deviceId: "device-b",
    conflictResolver: async () => { throw new Error("unexpected conflict"); },
    now: "2026-06-03T00:00:00.000Z"
  });
  assert.equal(resB3.primary.changed, true);
  assert.equal(resB3.primary.generation, 3);
  assert.equal(resB3.backups.every(b => b.changed && b.deletedFiles === 1), true);
  const manifestDeleted = JSON.parse(Util.utf8Decode((await primaryStore.get(`${PREFIX}/manifest.prop`)).bytes));
  assert.equal(manifestDeleted.objects.item.ITEM0001, undefined);
  assert.equal(manifestDeleted.objects.item.ATTACH01, undefined);
  assert.ok(manifestDeleted.tombstones.item.ITEM0001);
  assert.ok(manifestDeleted.tombstones.item.ATTACH01);
  assert.deepEqual(manifestDeleted.files, {});
  assert.equal(await primaryStore.get(`${PREFIX}/files/ATTACH01.zip`), null);
  assert.equal(await backup1Store.get(`${PREFIX_B1}/files/ATTACH01.zip`), null);

  // Device A pulls the deletion.
  const resA3 = await Repo.syncAll({
    local: localA,
    primaryRepo,
    backupRepos: [backup1Repo, backup2Repo],
    state: { base: resA2.base },
    deviceId: "device-a",
    conflictResolver: async () => { throw new Error("unexpected conflict"); },
    now: "2026-06-03T01:00:00.000Z"
  });
  assert.equal(resA3.primary.changed, false);
  assert.equal(localA.objects.item.ITEM0001, undefined);
  assert.equal(localA.objects.item.ATTACH01, undefined);
  assert.deepEqual(Object.keys((await localA.snapshot()).files), []);
});

test("syncAll: concurrent write conflict prompts and honors remote choice", async () => {
  const primaryStore = new MemoryStore();
  const primaryRepo = makeRepos(primaryStore);

  const localA = new MemoryLocal();
  localA.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const resA1 = await Repo.syncAll({
    local: localA,
    primaryRepo,
    state: { base: Merge.emptyBase() },
    deviceId: "device-a",
    conflictResolver: async () => { throw new Error("unexpected conflict"); }
  });

  const localB = new MemoryLocal();
  localB.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const resB1 = await Repo.syncAll({
    local: localB,
    primaryRepo,
    state: { base: Merge.emptyBase() },
    deviceId: "device-b",
    conflictResolver: async () => { throw new Error("unexpected conflict"); }
  });
  const baseB = resB1.base;

  // Device A edits and pushes first.
  localA.setObject("item", "ITEM0001", makeItem("ITEM0001", "A-edit", {
    dateModified: "2026-06-05T00:00:00Z"
  }));
  const resA2 = await Repo.syncAll({
    local: localA,
    primaryRepo,
    state: { base: resA1.base },
    deviceId: "device-a",
    conflictResolver: async () => { throw new Error("unexpected conflict"); }
  });
  assert.equal(resA2.primary.generation, 2);

  // Device B edits the same item and pulls conflict.
  localB.setObject("item", "ITEM0001", makeItem("ITEM0001", "B-edit", {
    dateModified: "2026-06-05T01:00:00Z"
  }));
  const resolver = recordChoice("remote");
  const resB2 = await Repo.syncAll({
    local: localB,
    primaryRepo,
    state: { base: baseB },
    deviceId: "device-b",
    conflictResolver: resolver
  });
  assert.equal(resolver.calls.length, 1);
  assert.equal(resolver.calls[0].type, "object");
  assert.equal(resolver.calls[0].kind, "item");
  assert.equal(resB2.primary.changed, false);
  assert.equal(localB.objects.item.ITEM0001.title, "A-edit");
});

test("syncAll: CAS race retries cleanly without resurrecting or deleting concurrent additions", async () => {
  const baseStore = new MemoryStore();
  const baseRepo = makeRepos(baseStore);

  // Device A initializes generation 1.
  const localA = new MemoryLocal();
  localA.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const resA = await Repo.syncAll({
    local: localA,
    primaryRepo: baseRepo,
    state: { base: Merge.emptyBase() },
    deviceId: "device-a",
    conflictResolver: async () => { throw new Error("unexpected conflict"); }
  });

  // Device D concurrently adds a new item and produces generation 2 on a clone.
  const storeForD = cloneStore(baseStore);
  const repoForD = makeRepos(storeForD);
  const localD = new MemoryLocal();
  localD.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  localD.setObject("item", "NEWD0001", makeItem("NEWD0001", "Concurrent addition"));
  await Repo.syncAll({
    local: localD,
    primaryRepo: repoForD,
    state: { base: resA.base },
    deviceId: "device-d",
    conflictResolver: async () => { throw new Error("unexpected conflict"); }
  });

  // Device C starts from generation 1, edits ITEM0001, and races with D's generation 2.
  const storeForC = cloneStore(baseStore);
  const repoForC = makeRepos(storeForC);
  const localC = new MemoryLocal();
  localC.setObject("item", "ITEM0001", makeItem("ITEM0001", "C-edit", {
    dateModified: "2026-06-06T00:00:00Z"
  }));

  let injected = false;
  storeForC.beforePut = async (store, path, bytes, options) => {
    if (!injected && path === `${PREFIX}/manifest.prop` && options.ifMatch) {
      injected = true;
      store.data.clear();
      for (const [key, entry] of storeForD.data.entries()) {
        store.data.set(key, {
          bytes: Uint8Array.from(entry.bytes),
          etag: entry.etag + "-d"
        });
      }
      store.counter += 50;
    }
  };

  const resolver = recordChoice("local");
  const resC = await Repo.syncAll({
    local: localC,
    primaryRepo: repoForC,
    state: { base: resA.base },
    deviceId: "device-c",
    conflictResolver: async () => { throw new Error("unexpected conflict"); }
  });

  assert.equal(injected, true);
  assert.equal(resC.primary.changed, true);
  assert.equal(resC.primary.generation, 3);
  assert.equal(localC.objects.item.ITEM0001.title, "C-edit");
  assert.equal(localC.objects.item.NEWD0001.title, "Concurrent addition");
  const finalManifest = JSON.parse(Util.utf8Decode((await storeForC.get(`${PREFIX}/manifest.prop`)).bytes));
  assert.equal(finalManifest.objects.item.ITEM0001.data.title, "C-edit");
  assert.equal(finalManifest.objects.item.NEWD0001.data.title, "Concurrent addition");
  assert.equal(finalManifest.tombstones.item.NEWD0001, undefined);
});

test("syncAll: backup failure does not fail primary sync", async () => {
  const primaryStore = new MemoryStore();
  const primaryRepo = makeRepos(primaryStore);
  const failingBackup = {
    name: "broken-backup",
    async readManifest() { throw new Error("network down"); },
    async writeManifest() {},
    async putFile() {},
    async deleteFile() {}
  };

  const local = new MemoryLocal();
  local.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const res = await Repo.syncAll({
    local,
    primaryRepo,
    backupRepos: [failingBackup],
    state: { base: Merge.emptyBase() },
    deviceId: "device-a",
    conflictResolver: async () => { throw new Error("unexpected conflict"); }
  });
  assert.equal(res.primary.changed, true);
  assert.equal(res.backups[0].error, "network down");
});
