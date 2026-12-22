"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Util = require("../addon/content/lib/util.js");
const Merge = require("../addon/content/lib/merge.js");
const {
  makeItem,
  makeAttachment,
  MemoryLocal,
  recordChoice
} = require("./helpers.js");

function noConflict() {
  return async (conflict) => {
    throw new Error(`Unexpected conflict: ${conflict.type} ${conflict.kind} ${conflict.key}`);
  };
}

test("reconcile: new local object is merged without conflict", async () => {
  const local = new MemoryLocal();
  local.setObject("item", "ITEM0001", makeItem("ITEM0001", "Local paper"));
  const localSnap = await local.snapshot();

  const result = await Merge.reconcile({
    base: Merge.emptyBase(),
    local: localSnap,
    remote: Merge.emptySnapshot(),
    resolveConflict: noConflict()
  });

  assert.equal(result.conflicts.length, 0);
  assert.equal(result.applyLocal.length, 0);
  assert.equal(result.merged.objects.item.ITEM0001.hash, localSnap.objects.item.ITEM0001.hash);
  assert.equal(result.merged.objects.item.ITEM0001.data.title, "Local paper");
  assert.deepEqual(result.uploadFiles, []);
  assert.deepEqual(result.downloadFiles, []);
});

test("reconcile: new remote object is pulled locally", async () => {
  const remoteLocal = new MemoryLocal();
  remoteLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "Remote paper"));
  const remoteSnap = await remoteLocal.snapshot();

  const result = await Merge.reconcile({
    base: Merge.emptyBase(),
    local: Merge.emptySnapshot(),
    remote: remoteSnap,
    resolveConflict: noConflict()
  });

  assert.equal(result.applyLocal.length, 1);
  assert.equal(result.applyLocal[0].op, "put");
  assert.equal(result.applyLocal[0].key, "ITEM0001");
  assert.equal(result.applyLocal[0].data.title, "Remote paper");
  assert.equal(result.merged.objects.item.ITEM0001.hash, remoteSnap.objects.item.ITEM0001.hash);
});

test("reconcile: one-sided updates propagate without conflict", async () => {
  const oldLocal = new MemoryLocal();
  oldLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const baseSnap = await oldLocal.snapshot();
  const base = Merge.baseFromSnapshot(baseSnap);

  const localEdited = new MemoryLocal();
  localEdited.setObject("item", "ITEM0001", makeItem("ITEM0001", "v2-local"));

  const remoteEditedLocal = new MemoryLocal();
  remoteEditedLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v2-remote"));
  const remoteEditedSnap = await remoteEditedLocal.snapshot();

  const pushResult = await Merge.reconcile({
    base,
    local: await localEdited.snapshot(),
    remote: baseSnap,
    resolveConflict: noConflict()
  });
  assert.equal(pushResult.applyLocal.length, 0);
  assert.equal(pushResult.merged.objects.item.ITEM0001.data.title, "v2-local");

  const pullResult = await Merge.reconcile({
    base,
    local: baseSnap,
    remote: remoteEditedSnap,
    resolveConflict: noConflict()
  });
  assert.equal(pullResult.applyLocal.length, 1);
  assert.equal(pullResult.applyLocal[0].data.title, "v2-remote");
  assert.equal(pullResult.merged.objects.item.ITEM0001.data.title, "v2-remote");
});

test("reconcile: both sides changed differently prompts and honors choice", async () => {
  const oldLocal = new MemoryLocal();
  oldLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const baseSnap = await oldLocal.snapshot();
  const base = Merge.baseFromSnapshot(baseSnap);

  const local = new MemoryLocal();
  local.setObject("item", "ITEM0001", makeItem("ITEM0001", "local-edit"));
  const localSnap = await local.snapshot();

  const remote = new MemoryLocal();
  remote.setObject("item", "ITEM0001", makeItem("ITEM0001", "remote-edit"));
  const remoteSnap = await remote.snapshot();

  const keepLocal = recordChoice("local");
  const resLocal = await Merge.reconcile({
    base,
    local: localSnap,
    remote: remoteSnap,
    resolveConflict: keepLocal
  });
  assert.equal(keepLocal.calls.length, 1);
  assert.equal(keepLocal.calls[0].kind, "item");
  assert.equal(keepLocal.calls[0].key, "ITEM0001");
  assert.equal(resLocal.merged.objects.item.ITEM0001.data.title, "local-edit");
  assert.equal(resLocal.applyLocal.length, 0);
  assert.equal(resLocal.conflicts[0].resolution, "local");

  const keepRemote = recordChoice("remote");
  const resRemote = await Merge.reconcile({
    base,
    local: localSnap,
    remote: remoteSnap,
    resolveConflict: keepRemote
  });
  assert.equal(resRemote.merged.objects.item.ITEM0001.data.title, "remote-edit");
  assert.equal(resRemote.applyLocal.length, 1);
  assert.equal(resRemote.applyLocal[0].data.title, "remote-edit");
  assert.equal(resRemote.conflicts[0].resolution, "remote");
});

test("reconcile: identical edits on both sides converge without conflict", async () => {
  const oldLocal = new MemoryLocal();
  oldLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const baseSnap = await oldLocal.snapshot();
  const base = Merge.baseFromSnapshot(baseSnap);

  const local = new MemoryLocal();
  local.setObject("item", "ITEM0001", makeItem("ITEM0001", "same-edit"));
  const remote = new MemoryLocal();
  remote.setObject("item", "ITEM0001", makeItem("ITEM0001", "same-edit"));

  const result = await Merge.reconcile({
    base,
    local: await local.snapshot(),
    remote: await remote.snapshot(),
    resolveConflict: noConflict()
  });
  assert.equal(result.conflicts.length, 0);
  assert.equal(result.applyLocal.length, 0);
  assert.equal(result.merged.objects.item.ITEM0001.data.title, "same-edit");
});

test("reconcile: local and remote deletion propagates tombstones", async () => {
  const oldLocal = new MemoryLocal();
  oldLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const baseSnap = await oldLocal.snapshot();
  const base = Merge.baseFromSnapshot(baseSnap);

  const localDeleted = await Merge.reconcile({
    base,
    local: Merge.emptySnapshot(),
    remote: baseSnap,
    resolveConflict: noConflict()
  });
  assert.equal(localDeleted.merged.objects.item.ITEM0001, undefined);
  assert.ok(localDeleted.merged.tombstones.item.ITEM0001);
  assert.equal(localDeleted.applyLocal.length, 0);

  const remoteDeleted = await Merge.reconcile({
    base,
    local: baseSnap,
    remote: Merge.emptySnapshot(),
    resolveConflict: noConflict()
  });
  assert.equal(remoteDeleted.merged.objects.item.ITEM0001, undefined);
  assert.ok(remoteDeleted.merged.tombstones.item.ITEM0001);
  assert.equal(remoteDeleted.applyLocal.length, 1);
  assert.equal(remoteDeleted.applyLocal[0].op, "delete");
});

test("reconcile: delete vs modify is a conflict and remote choice restores item", async () => {
  const oldLocal = new MemoryLocal();
  oldLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const baseSnap = await oldLocal.snapshot();
  const base = Merge.baseFromSnapshot(baseSnap);

  const remote = new MemoryLocal();
  remote.setObject("item", "ITEM0001", makeItem("ITEM0001", "remote-edit"));
  const remoteSnap = await remote.snapshot();

  const keepRemote = recordChoice("remote");
  const resRemote = await Merge.reconcile({
    base,
    local: Merge.emptySnapshot(),
    remote: remoteSnap,
    resolveConflict: keepRemote
  });
  assert.equal(keepRemote.calls.length, 1);
  assert.equal(resRemote.merged.objects.item.ITEM0001.data.title, "remote-edit");
  assert.equal(resRemote.applyLocal.length, 1);
  assert.equal(resRemote.applyLocal[0].op, "put");

  const keepLocal = recordChoice("local");
  const resLocal = await Merge.reconcile({
    base,
    local: Merge.emptySnapshot(),
    remote: remoteSnap,
    resolveConflict: keepLocal
  });
  assert.equal(resLocal.merged.objects.item.ITEM0001, undefined);
  assert.ok(resLocal.merged.tombstones.item.ITEM0001);
  assert.equal(resLocal.applyLocal.length, 0);
});

test("reconcile: tombstone timestamp stays stable across repeated reconciles", async () => {
  const oldLocal = new MemoryLocal();
  oldLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const baseSnap = await oldLocal.snapshot();

  const first = await Merge.reconcile({
    base: Merge.baseFromSnapshot(baseSnap),
    local: Merge.emptySnapshot(),
    remote: baseSnap,
    resolveConflict: noConflict(),
    now: "2026-06-01T00:00:00.000Z"
  });
  assert.equal(first.merged.tombstones.item.ITEM0001, "2026-06-01T00:00:00.000Z");

  const second = await Merge.reconcile({
    base: Merge.baseFromMerged(first.merged),
    local: Merge.emptySnapshot(),
    remote: Merge.snapshotFromManifest({
      objects: first.merged.objects,
      files: first.merged.files,
      tombstones: first.merged.tombstones
    }),
    resolveConflict: noConflict(),
    now: "2026-06-02T00:00:00.000Z"
  });
  assert.equal(second.merged.tombstones.item.ITEM0001, "2026-06-01T00:00:00.000Z");
  assert.equal(second.conflicts.length, 0);
});

test("reconcile: attachment files upload, download and conflict resolution", async () => {
  const remoteEmpty = Merge.emptySnapshot();

  const local = new MemoryLocal();
  local.setObject("item", "PARENT01", makeItem("PARENT01", "Paper"));
  local.setObject("item", "ATTACH01", makeAttachment("ATTACH01", "PARENT01", "paper.pdf"));
  local.setFile("ATTACH01", Buffer.from("pdf-v1"));

  const localSnap = await local.snapshot();
  const initial = await Merge.reconcile({
    base: Merge.emptyBase(),
    local: localSnap,
    remote: remoteEmpty,
    resolveConflict: noConflict()
  });
  assert.deepEqual(initial.uploadFiles, ["ATTACH01"]);
  assert.deepEqual(initial.downloadFiles, []);
  assert.equal(initial.merged.files.ATTACH01.filename, "paper.pdf");
  assert.equal(initial.merged.files.ATTACH01.md5, localSnap.files.ATTACH01.md5);

  // Pull remote attachment + file into an empty local library.
  const pulled = await Merge.reconcile({
    base: Merge.emptyBase(),
    local: Merge.emptySnapshot(),
    remote: localSnap,
    resolveConflict: noConflict()
  });
  assert.deepEqual(pulled.downloadFiles, ["ATTACH01"]);
  assert.equal(pulled.applyLocal.length, 2);
  assert.equal(pulled.merged.files.ATTACH01.md5, localSnap.files.ATTACH01.md5);

  // Local modifies file; remote unchanged -> upload.
  const base = Merge.baseFromSnapshot(localSnap);
  local.setFile("ATTACH01", Buffer.from("pdf-v2-local"), { filename: "paper.pdf" });
  const uploadSnap = await local.snapshot();
  const uploaded = await Merge.reconcile({
    base,
    local: uploadSnap,
    remote: localSnap,
    resolveConflict: noConflict()
  });
  assert.deepEqual(uploaded.uploadFiles, ["ATTACH01"]);
  assert.ok(uploaded.merged.files.ATTACH01.md5 !== localSnap.files.ATTACH01.md5);

  // Remote modifies file; local unchanged -> download.
  const remoteLocal = new MemoryLocal();
  remoteLocal.setObject("item", "PARENT01", makeItem("PARENT01", "Paper"));
  remoteLocal.setObject("item", "ATTACH01", makeAttachment("ATTACH01", "PARENT01", "paper.pdf"));
  remoteLocal.setFile("ATTACH01", Buffer.from("pdf-v2-remote"), { filename: "paper.pdf" });
  const remoteSnap = await remoteLocal.snapshot();
  const downloaded = await Merge.reconcile({
    base,
    local: localSnap,
    remote: remoteSnap,
    resolveConflict: noConflict()
  });
  assert.deepEqual(downloaded.downloadFiles, ["ATTACH01"]);
  assert.deepEqual(downloaded.uploadFiles, []);
  assert.equal(downloaded.merged.files.ATTACH01.md5, remoteSnap.files.ATTACH01.md5);

  // Both sides modify file differently -> conflict.
  const resolver = recordChoice("remote");
  const conflicted = await Merge.reconcile({
    base,
    local: uploadSnap,
    remote: remoteSnap,
    resolveConflict: resolver
  });
  assert.equal(resolver.calls.length, 1);
  assert.equal(resolver.calls[0].type, "file");
  assert.equal(conflicted.conflicts[0].type, "file");
  assert.deepEqual(conflicted.downloadFiles, ["ATTACH01"]);
  assert.equal(conflicted.merged.files.ATTACH01.md5, remoteSnap.files.ATTACH01.md5);
});

test("contentHash is deterministic regardless of key insertion order", async () => {
  const a = await Merge.hashData({ b: 1, a: { y: 2, x: [3, 2, 1] } });
  const b = await Merge.hashData({ a: { x: [3, 2, 1], y: 2 }, b: 1 });
  assert.equal(a, b);
  const ch1 = await Merge.contentHash({
    objects: { ...Merge.emptyObjects(), item: { B: { hash: "h2", data: { b: 2 } }, A: { hash: "h1", data: { a: 1 } } } },
    files: {},
    tombstones: Merge.emptyTombstones()
  });
  const ch2 = await Merge.contentHash({
    objects: { ...Merge.emptyObjects(), item: { A: { hash: "h1", data: { a: 1 } }, B: { hash: "h2", data: { b: 2 } } } },
    files: {},
    tombstones: Merge.emptyTombstones()
  });
  assert.equal(ch1, ch2);
});

test("reconcile: conflict abort throws AbortSyncError", async () => {
  const oldLocal = new MemoryLocal();
  oldLocal.setObject("item", "ITEM0001", makeItem("ITEM0001", "v1"));
  const baseSnap = await oldLocal.snapshot();
  const local = new MemoryLocal();
  local.setObject("item", "ITEM0001", makeItem("ITEM0001", "local"));
  const remote = new MemoryLocal();
  remote.setObject("item", "ITEM0001", makeItem("ITEM0001", "remote"));

  const localSnap = await local.snapshot();
  const remoteSnap = await remote.snapshot();
  await assert.rejects(
    () => Merge.reconcile({
      base: Merge.baseFromSnapshot(baseSnap),
      local: localSnap,
      remote: remoteSnap,
      resolveConflict: async () => "abort"
    }),
    (e) => e instanceof Util.AbortSyncError
  );
});
