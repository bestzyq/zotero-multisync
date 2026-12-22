(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./util.js"));
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.Merge = factory(root.ZMS.Util);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util) {
  "use strict";

  const KINDS = ["item", "collection", "search", "setting"];
  const STORED_LINK_MODES = new Set(["imported_file", "imported_url", "embedded_image"]);

  function emptyObjects() {
    const out = {};
    for (const kind of KINDS) {
      out[kind] = {};
    }
    return out;
  }

  function emptyTombstones() {
    const out = {};
    for (const kind of KINDS) {
      out[kind] = {};
    }
    return out;
  }

  function emptyBase() {
    return { objects: emptyObjects(), files: {}, tombstones: emptyTombstones() };
  }

  function emptySnapshot() {
    return { objects: emptyObjects(), files: {}, tombstones: emptyTombstones() };
  }

  function mapFor(container, kind) {
    return (container && container[kind]) || {};
  }

  function snapshotFromManifest(manifest) {
    const snapshot = emptySnapshot();
    if (!manifest) {
      return snapshot;
    }
    for (const kind of KINDS) {
      const source = mapFor(manifest.objects, kind);
      for (const key of Object.keys(source)) {
        const record = source[key];
        snapshot.objects[kind][key] = { hash: record.hash, data: record.data };
      }
      const tombs = mapFor(manifest.tombstones, kind);
      for (const key of Object.keys(tombs)) {
        snapshot.tombstones[kind][key] = tombs[key];
      }
    }
    snapshot.files = Object.assign({}, manifest.files || {});
    return snapshot;
  }

  function baseFromMerged(merged) {
    const base = emptyBase();
    for (const kind of KINDS) {
      const source = mapFor(merged.objects, kind);
      for (const key of Object.keys(source)) {
        base.objects[kind][key] = source[key].hash;
      }
      const tombs = mapFor(merged.tombstones, kind);
      for (const key of Object.keys(tombs)) {
        base.tombstones[kind][key] = tombs[key];
      }
    }
    base.files = Object.assign({}, merged.files || {});
    return base;
  }

  function baseFromSnapshot(snapshot) {
    const base = emptyBase();
    for (const kind of KINDS) {
      const source = mapFor(snapshot.objects, kind);
      for (const key of Object.keys(source)) {
        base.objects[kind][key] = source[key].hash;
      }
      const tombs = mapFor(snapshot.tombstones, kind);
      for (const key of Object.keys(tombs)) {
        base.tombstones[kind][key] = tombs[key];
      }
    }
    base.files = Object.assign({}, snapshot.files || {});
    return base;
  }

  async function hashData(data) {
    return Util.sha256Hex(Util.canonicalJSON(data));
  }

  async function contentHash(merged) {
    const normalized = {
      objects: {},
      files: merged.files || {},
      tombstones: merged.tombstones || {}
    };
    for (const kind of KINDS) {
      normalized.objects[kind] = {};
      const source = mapFor(merged.objects, kind);
      for (const key of Object.keys(source)) {
        normalized.objects[kind][key] = {
          hash: source[key].hash,
          data: source[key].data
        };
      }
    }
    return Util.sha256Hex(Util.canonicalJSON(normalized));
  }

  function sameHash(a, b) {
    return (a || null) === (b || null);
  }

  function stateEq(a, b) {
    if (!a && !b) return true;
    if (!a || !b) return false;
    if (a.live !== b.live) return false;
    if (a.live) return a.hash === b.hash;
    return true;
  }

  function describeState(state) {
    if (!state) return "absent";
    if (state.live) return { live: true, hash: state.hash };
    return { live: false, deletedAt: state.deletedAt || null };
  }

  function isStoredAttachmentData(data) {
    return !!(data
      && data.itemType === "attachment"
      && STORED_LINK_MODES.has(data.linkMode)
      && data.filename);
  }

  function unionKeys(...maps) {
    const keys = new Set();
    for (const map of maps) {
      for (const key of Object.keys(map || {})) {
        keys.add(key);
      }
    }
    return Array.from(keys).sort();
  }

  /**
   * Three-way reconcile between last synced base, current local library and primary manifest.
   * resolveConflict is awaited and must return "local" or "remote".
   */
  async function reconcile(options) {
    const { base, local, remote } = options;
    const resolveConflict = options.resolveConflict;
    const now = options.now || Util.nowIso();
    const baseSnapshot = base || emptyBase();
    const localSnapshot = local || emptySnapshot();
    const remoteSnapshot = remote || emptySnapshot();

    const merged = {
      objects: emptyObjects(),
      files: {},
      tombstones: emptyTombstones()
    };
    const applyLocal = [];
    const uploadFiles = new Set();
    const downloadFiles = new Set();
    const conflicts = [];

    for (const kind of KINDS) {
      const baseLive = mapFor(baseSnapshot.objects, kind);
      const baseTombs = mapFor(baseSnapshot.tombstones, kind);
      const localObjs = mapFor(localSnapshot.objects, kind);
      const remoteObjs = mapFor(remoteSnapshot.objects, kind);
      const remoteTombs = mapFor(remoteSnapshot.tombstones, kind);

      const keys = unionKeys(baseLive, baseTombs, localObjs, remoteObjs, remoteTombs);
      for (const key of keys) {
        const baseHash = baseLive[key] || null;
        const baseTomb = baseTombs[key] || null;
        const localRec = localObjs[key] || null;
        const remoteRec = remoteObjs[key] || null;
        const remoteTomb = remoteTombs[key] || null;

        const baseState = baseHash
          ? { live: true, hash: baseHash }
          : baseTomb
            ? { live: false, deletedAt: baseTomb }
            : null;

        let localState;
        if (localRec) {
          localState = { live: true, hash: localRec.hash };
        } else if (baseHash) {
          localState = { live: false, deletedAt: now };
        } else if (baseTomb) {
          localState = { live: false, deletedAt: baseTomb };
        } else if (remoteTomb && !remoteRec) {
          localState = { live: false, deletedAt: remoteTomb };
        } else {
          localState = null;
        }

        let remoteState;
        if (remoteRec) {
          remoteState = { live: true, hash: remoteRec.hash };
        } else if (remoteTomb) {
          remoteState = { live: false, deletedAt: remoteTomb };
        } else if (baseHash) {
          remoteState = { live: false, deletedAt: now };
        } else if (baseTomb) {
          remoteState = { live: false, deletedAt: baseTomb };
        } else {
          remoteState = null;
        }

        const localChanged = !stateEq(baseState, localState);
        const remoteChanged = !stateEq(baseState, remoteState);

        let chosen;
        if (!localChanged && !remoteChanged) {
          chosen = { side: "base", state: baseState };
        } else if (localChanged && !remoteChanged) {
          chosen = { side: "local", state: localState };
        } else if (!localChanged && remoteChanged) {
          chosen = { side: "remote", state: remoteState };
        } else if (stateEq(localState, remoteState)) {
          chosen = { side: "converged", state: localState };
        } else {
          if (typeof resolveConflict !== "function") {
            throw new Util.AbortSyncError(`Unresolved conflict for ${kind} ${key}`);
          }
          const localData = localRec ? localRec.data : null;
          const remoteData = remoteRec ? remoteRec.data : null;
          const resolution = await resolveConflict({
            type: "object",
            kind,
            key,
            base: describeState(baseState),
            local: describeState(localState),
            remote: describeState(remoteState),
            localData,
            remoteData,
            localHash: localRec ? localRec.hash : null,
            remoteHash: remoteRec ? remoteRec.hash : null
          });
          if (resolution !== "local" && resolution !== "remote") {
            throw new Util.AbortSyncError("Sync aborted while resolving conflict");
          }
          chosen = { side: resolution, state: resolution === "local" ? localState : remoteState };
          conflicts.push({ type: "object", kind, key, resolution });
        }

        if (chosen.state && chosen.state.live) {
          let rec;
          if (chosen.side === "remote" || chosen.side === "converged" && !localRec) {
            rec = remoteRec;
          }
          else if (chosen.side === "local" || chosen.side === "converged") {
            rec = localRec || remoteRec;
          }
          else if (chosen.side === "base") {
            rec = localRec || remoteRec;
          }
          if (!rec) {
            throw new Util.ZmsError(`Missing data for merged ${kind} ${key}`);
          }
          merged.objects[kind][key] = { hash: rec.hash, data: rec.data };

          const needsLocalPut = (chosen.side === "remote" || conflicts.some(c => c.type === "object" && c.kind === kind && c.key === key && c.resolution === "remote"))
            ? true
            : false;
          if (needsLocalPut) {
            const localCurrentlyLive = !!localRec && localRec.hash === rec.hash;
            if (!localCurrentlyLive) {
              applyLocal.push({ op: "put", kind, key, hash: rec.hash, data: rec.data });
            }
          }
        }
        else if (chosen.state && chosen.state.live === false) {
          const deletedAt = Util.maxIso(
            Util.maxIso(baseState && baseState.deletedAt, localState && localState.deletedAt),
            remoteState && remoteState.deletedAt
          ) || now;
          merged.tombstones[kind][key] = deletedAt;
          const remoteWonDelete = chosen.side === "remote";
          if (remoteWonDelete && localRec) {
            applyLocal.push({ op: "delete", kind, key });
          }
        }
      }
    }

    // Files are reconciled for stored attachment items that survived the object merge.
    const baseFiles = baseSnapshot.files || {};
    const localFiles = localSnapshot.files || {};
    const remoteFiles = remoteSnapshot.files || {};
    const fileKeys = unionKeys(baseFiles, localFiles, remoteFiles);

    for (const key of fileKeys) {
      const itemRec = merged.objects.item[key];
      const itemData = itemRec ? itemRec.data : null;
      if (!isStoredAttachmentData(itemData)) {
        continue;
      }

      const baseF = baseFiles[key] || null;
      const localF = localFiles[key] || null;
      const remoteF = remoteFiles[key] || null;

      if (!localF && !remoteF) {
        continue;
      }

      let chosenContent = null;
      let action = null;

      if (localF && !remoteF) {
        chosenContent = localF;
        action = "upload";
      }
      else if (remoteF && !localF) {
        chosenContent = remoteF;
        action = "download";
      }
      else if (localF.md5 === remoteF.md5) {
        chosenContent = localF;
      }
      else {
        const baseMd5 = baseF ? baseF.md5 : null;
        const localUnchanged = !!baseF && localF.md5 === baseMd5;
        const remoteUnchanged = !!baseF && remoteF.md5 === baseMd5;

        if (localUnchanged && !remoteUnchanged) {
          chosenContent = remoteF;
          action = "download";
        }
        else if (remoteUnchanged && !localUnchanged) {
          chosenContent = localF;
          action = "upload";
        }
        else {
          if (typeof resolveConflict !== "function") {
            throw new Util.AbortSyncError(`Unresolved file conflict for attachment ${key}`);
          }
          const resolution = await resolveConflict({
            type: "file",
            kind: "attachment",
            key,
            baseFile: baseF,
            localFile: localF,
            remoteFile: remoteF,
            itemData
          });
          if (resolution !== "local" && resolution !== "remote") {
            throw new Util.AbortSyncError("Sync aborted while resolving file conflict");
          }
          if (resolution === "local") {
            chosenContent = localF;
            action = "upload";
          }
          else {
            chosenContent = remoteF;
            action = "download";
          }
          conflicts.push({ type: "file", kind: "attachment", key, resolution });
        }
      }

      if (action === "upload") {
        uploadFiles.add(key);
      }
      else if (action === "download") {
        downloadFiles.add(key);
      }

      merged.files[key] = {
        filename: itemData.filename,
        contentType: itemData.contentType || chosenContent.contentType || "application/octet-stream",
        size: chosenContent.size ?? null,
        md5: chosenContent.md5,
        mtime: chosenContent.mtime ?? null
      };
    }

    return {
      merged,
      applyLocal,
      uploadFiles: Array.from(uploadFiles),
      downloadFiles: Array.from(downloadFiles),
      conflicts
    };
  }

  return {
    KINDS,
    STORED_LINK_MODES,
    emptyObjects,
    emptyTombstones,
    emptyBase,
    emptySnapshot,
    snapshotFromManifest,
    baseFromMerged,
    baseFromSnapshot,
    hashData,
    contentHash,
    isStoredAttachmentData,
    reconcile
  };
});
