(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./util.js"), require("./merge.js"));
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.Repo = factory(root.ZMS.Util, root.ZMS.Merge);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util, Merge) {
  "use strict";

  const MANIFEST_FORMAT = "zotero-multisync/manifest";
  const MANIFEST_VERSION = 1;
  const MANIFEST_FILE = "manifest.prop";
  const FILES_DIR = "files";

  function joinPath(...parts) {
    return parts
      .filter(part => part !== undefined && part !== null && String(part) !== "")
      .map((part, index) => {
        const value = String(part).replace(/^\/+|\/+$/g, "");
        return index === 0 ? value : value;
      })
      .filter(part => part !== "")
      .join("/");
  }

  async function getManifestContentHash(manifest) {
    if (manifest && manifest.contentHash) {
      return manifest.contentHash;
    }
    if (!manifest) {
      return null;
    }
    return Merge.contentHash({
      objects: manifest.objects || Merge.emptyObjects(),
      files: manifest.files || {},
      tombstones: manifest.tombstones || Merge.emptyTombstones()
    });
  }

  function validateManifest(manifest) {
    if (!manifest || typeof manifest !== "object") {
      throw new Util.ZmsError("主源 manifest 格式无效：不是 JSON 对象", "ERR_BAD_MANIFEST");
    }
    if (manifest.format !== MANIFEST_FORMAT) {
      throw new Util.ZmsError(
        `不支持的 manifest 格式：${manifest.format || "(缺失)"}`,
        "ERR_BAD_MANIFEST"
      );
    }
    if (Number(manifest.formatVersion) > MANIFEST_VERSION) {
      throw new Util.ZmsError(
        `manifest 版本 ${manifest.formatVersion} 高于插件支持的版本 ${MANIFEST_VERSION}，请升级插件`,
        "ERR_MANIFEST_VERSION"
      );
    }
    if (!manifest.objects || typeof manifest.objects !== "object") {
      manifest.objects = Merge.emptyObjects();
    }
    if (!manifest.files || typeof manifest.files !== "object") {
      manifest.files = {};
    }
    if (!manifest.tombstones || typeof manifest.tombstones !== "object") {
      manifest.tombstones = Merge.emptyTombstones();
    }
    return manifest;
  }

  class RemoteRepo {
    constructor(options) {
      if (!options || !options.store) {
        throw new Util.ZmsError("RemoteRepo 需要 store", "ERR_NO_STORE");
      }
      this.store = options.store;
      this.prefix = String(options.prefix || "zotero-multisync").replace(/^\/+|\/+$/g, "");
      this.name = options.name || this.store.name || "remote";
    }

    manifestPath() {
      return joinPath(this.prefix, MANIFEST_FILE);
    }

    filePath(key) {
      return joinPath(this.prefix, FILES_DIR, `${key}.zip`);
    }

    async readManifest() {
      const result = await this.store.get(this.manifestPath());
      if (!result) {
        return null;
      }
      let manifest;
      try {
        manifest = JSON.parse(Util.utf8Decode(result.bytes));
      }
      catch (e) {
        throw new Util.ZmsError(`无法解析主源 manifest：${e.message}`, "ERR_BAD_MANIFEST_JSON");
      }
      validateManifest(manifest);
      return { manifest, etag: result.etag || null };
    }

    async writeManifest(manifest, options = {}) {
      const bytes = Util.utf8Encode(JSON.stringify(manifest));
      const putOptions = { contentType: "application/json" };
      if (options.unconditional) {
        return this.store.put(this.manifestPath(), bytes, putOptions);
      }

      const expectedHash = options.expectedContentHash || null;

      // Read-check before writing. Some WebDAV servers (e.g. data.cstcloud.cn) ignore
      // If-Match / If-None-Match, so this is the main guard against concurrent overwrites.
      const current = await this.readManifest();
      if (options.create) {
        if (current) {
          throw new Util.PreconditionFailedError("主源 manifest 已被其他设备创建");
        }
        putOptions.ifNoneMatch = "*";
      }
      else {
        const currentHash = current ? await getManifestContentHash(current.manifest) : null;
        if (!current || (expectedHash && currentHash !== expectedHash)) {
          throw new Util.PreconditionFailedError("主源 manifest 已被其他设备修改");
        }
        const etag = options.etag || current.etag;
        if (etag) {
          putOptions.ifMatch = etag;
        }
      }

      try {
        return await this.store.put(this.manifestPath(), bytes, putOptions);
      }
      catch (e) {
        if (e instanceof Util.ConditionalUnsupportedError) {
          return this.store.put(this.manifestPath(), bytes, { contentType: "application/json" });
        }
        throw e;
      }
    }

    async putFile(key, bytes) {
      return this.store.put(this.filePath(key), bytes, {
        contentType: "application/octet-stream"
      });
    }

    async getFile(key) {
      const result = await this.store.get(this.filePath(key));
      return result ? result.bytes : null;
    }

    async deleteFile(key) {
      return this.store.delete(this.filePath(key));
    }

    async test() {
      if (typeof this.store.test === "function") {
        await this.store.test();
      }
      else {
        await this.readManifest();
      }
      return true;
    }
  }

  function buildManifest({ repoId, generation, deviceId, contentHash, merged, now }) {
    return {
      format: MANIFEST_FORMAT,
      formatVersion: MANIFEST_VERSION,
      repoId,
      generation,
      updatedAt: now,
      writer: deviceId || "unknown",
      contentHash,
      objects: merged.objects,
      files: merged.files,
      tombstones: merged.tombstones
    };
  }

  function isEmptyMerged(merged) {
    for (const kind of Merge.KINDS) {
      const map = (merged.objects && merged.objects[kind]) || {};
      if (Object.keys(map).length > 0) return false;
      const tombs = (merged.tombstones && merged.tombstones[kind]) || {};
      if (Object.keys(tombs).length > 0) return false;
    }
    return Object.keys(merged.files || {}).length === 0;
  }

  /**
   * Synchronize local library with primary (bidirectional) then push to backups (one-way).
   *
   * local interface:
   *   snapshot() -> Promise<{objects, files}>
   *   applyChanges(ops) -> Promise<void>
   *   readFile(attachmentKey) -> Promise<Uint8Array>
   *   writeFile(attachmentKey, fileInfo, bytes) -> Promise<void>
   */
  async function syncAll(options) {
    const local = options.local;
    const primaryRepo = options.primaryRepo;
    const backups = options.backupRepos || [];
    const log = options.log || (() => {});
    const onProgress = options.onProgress || (() => {});
    const maxAttempts = options.maxAttempts || 3;
    const nowFn = typeof options.now === "function" ? options.now : Util.nowIso;
    const syncNow = nowFn();

    if (!local) {
      throw new Util.ZmsError("缺少本地适配器", "ERR_NO_LOCAL");
    }
    if (!primaryRepo) {
      throw new Util.ZmsError("尚未配置主源", "ERR_NO_PRIMARY");
    }

    let workingBase = options.state && options.state.base
      ? options.state.base
      : Merge.emptyBase();

    let remote = null;
    let reconcileResult = null;
    let outManifest = null;
    let primaryChanged = false;
    let lastDownloaded = [];
    let lastUploaded = [];
    let lastApplied = 0;
    const allConflicts = [];

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      onProgress({ phase: "read-primary", attempt });
      remote = await primaryRepo.readManifest();
      const remoteSnapshot = remote
        ? Merge.snapshotFromManifest(remote.manifest)
        : Merge.snapshotFromManifest(null);

      onProgress({ phase: "snapshot-local", attempt });
      const localSnapshot = await local.snapshot();

      onProgress({ phase: "reconcile", attempt });
      reconcileResult = await Merge.reconcile({
        base: workingBase,
        local: localSnapshot,
        remote: remoteSnapshot,
        resolveConflict: options.conflictResolver,
        now: syncNow
      });
      allConflicts.push(...reconcileResult.conflicts);

      // Upload missing/changed blobs before publishing the manifest, so a published
      // manifest never references blobs that aren't in the primary store yet.
      const remoteFiles = (remote && remote.manifest.files) || {};
      const uploadKeys = Object.keys(reconcileResult.merged.files).filter((key) => {
        const remoteInfo = remoteFiles[key];
        return !remoteInfo || remoteInfo.md5 !== reconcileResult.merged.files[key].md5;
      });
      const uploaded = [];
      for (const key of uploadKeys) {
        onProgress({ phase: "upload-file", key, attempt });
        const bytes = await local.readFile(key);
        await primaryRepo.putFile(key, bytes);
        uploaded.push(key);
      }
      lastUploaded = uploaded;

      const mergedContentHash = await Merge.contentHash(reconcileResult.merged);
      let remoteContentHash = null;
      if (remote) {
        remoteContentHash = await getManifestContentHash(remote.manifest);
      }

      let manifestWritten = false;
      if (remote && remoteContentHash === mergedContentHash) {
        outManifest = remote.manifest;
        if (!outManifest.contentHash) {
          outManifest = Object.assign({}, outManifest, { contentHash: mergedContentHash });
        }
        primaryChanged = false;
      }
      else if (!remote && isEmptyMerged(reconcileResult.merged)) {
        outManifest = null;
        primaryChanged = false;
      }
      else {
        const repoId = (remote && remote.manifest.repoId)
          || options.repoId
          || `repo-${Util.randomUUID()}`;
        const generation = (Number(remote && remote.manifest.generation) || 0) + 1;
        const manifest = buildManifest({
          repoId,
          generation,
          deviceId: options.deviceId,
          contentHash: mergedContentHash,
          merged: reconcileResult.merged,
          now: nowFn()
        });

        onProgress({ phase: "write-manifest", generation, attempt });
        try {
          await primaryRepo.writeManifest(manifest, {
            etag: remote ? remote.etag : null,
            create: !remote,
            expectedContentHash: remoteContentHash
          });
        }
        catch (e) {
          if (e instanceof Util.PreconditionFailedError) {
            if (attempt >= maxAttempts) {
              throw new Util.ZmsError(
                "主源在同步期间被其他设备反复修改，请稍后重试",
                "ERR_CAS_MAX_RETRIES",
                { cause: e }
              );
            }
            // Local library hasn't been modified yet, so retry cleanly from the same base.
            log(`主源在同步期间被更新，基于最新主源重新合并（第 ${attempt + 1} 次）`);
            continue;
          }
          throw e;
        }
        manifestWritten = true;
        outManifest = manifest;
        primaryChanged = true;

        const oldFiles = (remote && remote.manifest.files) || {};
        for (const key of Object.keys(oldFiles)) {
          if (!manifest.files[key]) {
            try {
              await primaryRepo.deleteFile(key);
            }
            catch (e) {
              log(`清理主源附件 ${key} 失败：${e.message}`);
            }
          }
        }
      }

      // Primary manifest is now at least as new as the merge result; apply remote-derived
      // object changes locally and fetch attachment blobs.
      if (reconcileResult.applyLocal.length) {
        onProgress({ phase: "apply-local", count: reconcileResult.applyLocal.length, attempt });
        await local.applyChanges(reconcileResult.applyLocal);
      }
      lastApplied = reconcileResult.applyLocal.length;

      const downloaded = [];
      for (const key of reconcileResult.downloadFiles) {
        const info = reconcileResult.merged.files[key];
        onProgress({ phase: "download-file", key, attempt });
        const bytes = await primaryRepo.getFile(key);
        if (!bytes) {
          throw new Util.ZmsError(
            `主源 manifest 引用了缺失的附件文件 ${key}（${info.filename}）`,
            "ERR_MISSING_REMOTE_FILE"
          );
        }
        await local.writeFile(key, info, bytes);
        downloaded.push(key);
      }
      lastDownloaded = downloaded;

      workingBase = Merge.baseFromMerged(reconcileResult.merged);
      if (manifestWritten) {
        log(`主源已更新到第 ${outManifest.generation} 版`);
      }
      break;
    }

    const primarySummary = {
      changed: primaryChanged,
      generation: outManifest
        ? outManifest.generation
        : (remote && remote.manifest.generation) || 0,
      repoId: outManifest
        ? outManifest.repoId
        : (remote && remote.manifest.repoId) || null,
      appliedLocal: lastApplied,
      downloadedFiles: lastDownloaded,
      uploadedFiles: lastUploaded,
      conflicts: allConflicts
    };

    const backupSummaries = [];
    for (const backup of backups) {
      const name = backup.name || "备源";
      const summary = {
        name,
        changed: false,
        skipped: false,
        uploadedFiles: 0,
        deletedFiles: 0
      };
      try {
        if (!outManifest) {
          summary.skipped = true;
          backupSummaries.push(summary);
          continue;
        }
        const backupCurrent = await backup.readManifest();
        const backupHash = backupCurrent
          ? await getManifestContentHash(backupCurrent.manifest)
          : null;
        if (backupCurrent && backupHash === outManifest.contentHash) {
          summary.skipped = true;
          backupSummaries.push(summary);
          continue;
        }

        const backupFiles = (backupCurrent && backupCurrent.manifest.files) || {};
        for (const [key, info] of Object.entries(outManifest.files || {})) {
          const existing = backupFiles[key];
          if (existing && existing.md5 === info.md5) {
            continue;
          }
          onProgress({ phase: "backup-upload-file", key, name });
          const bytes = await local.readFile(key);
          await backup.putFile(key, bytes);
          summary.uploadedFiles++;
        }

        onProgress({ phase: "backup-write-manifest", name });
        await backup.writeManifest(outManifest, { unconditional: true });
        summary.changed = true;

        for (const key of Object.keys(backupFiles)) {
          if (!outManifest.files[key]) {
            try {
              await backup.deleteFile(key);
              summary.deletedFiles++;
            }
            catch (e) {
              log(`备源「${name}」清理附件 ${key} 失败：${e.message}`);
            }
          }
        }
      }
      catch (e) {
        summary.error = e.message || String(e);
        log(`备源「${name}」推送失败：${summary.error}`);
      }
      backupSummaries.push(summary);
    }

    return {
      primary: primarySummary,
      backups: backupSummaries,
      base: workingBase
    };
  }

  return {
    MANIFEST_FORMAT,
    MANIFEST_VERSION,
    MANIFEST_FILE,
    FILES_DIR,
    RemoteRepo,
    getManifestContentHash,
    syncAll
  };
});
