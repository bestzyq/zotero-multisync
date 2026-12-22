(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./lib/util.js"), require("./lib/merge.js"));
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.ZoteroLibrary = factory(root.ZMS.Util, root.ZMS.Merge);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util, Merge) {
  "use strict";

  const ITEM_SAVE_OPTIONS = {
    skipDateModifiedUpdate: true,
    skipEditCheck: true,
    skipSelect: true,
    notifierData: {
      skipAutoSync: true,
      skipRenameFile: true
    }
  };

  const ITEM_JSON_DATA_TYPES = [
    "creators",
    "tags",
    "annotation",
    "annotationDeferred",
    "itemData",
    "note",
    "collections",
    "relations"
  ];

  function toPosixSafeFilename(name) {
    return String(name || "").replace(/[\\/]/g, "_");
  }

  async function loadDataTypesChunked(classObj, objects, dataTypes, chunkSize = 500) {
    if (!objects || !objects.length) return;
    for (let i = 0; i < objects.length; i += chunkSize) {
      await classObj.loadDataTypes(objects.slice(i, i + chunkSize), dataTypes);
    }
  }

  class ZoteroLibrary {
    constructor(options = {}) {
      this.libraryID = options.libraryID ?? Zotero.Libraries.userLibraryID;
      this.md5Cache = options.md5Cache || {};
      this.log = options.log || (() => {});
    }

    _log(message) {
      try {
        Zotero.debug(`[Zotero MultiSync] ${message}`);
      }
      catch (e) {}
      this.log(message);
    }

    async snapshot() {
      const snapshot = Merge.emptySnapshot();

      let items = [];
      try {
        items = await Zotero.Items.getAll(this.libraryID, false, true);
      }
      catch (e) {
        this._log(`读取条目失败：${e.message}`);
        throw e;
      }
      if (items.length) {
        try {
          await loadDataTypesChunked(Zotero.Items, items, ITEM_JSON_DATA_TYPES);
        }
        catch (e) {
          this._log(`加载条目关联数据失败：${e.message}`);
        }
      }

      for (const item of items) {
        if (!item || !item.key) continue;
        let data;
        try {
          data = item.toJSON({
            mode: "full",
            includeVersion: false,
            skipStorageProperties: true
          });
        }
        catch (e) {
          this._log(`序列化条目 ${item.key} 失败：${e.message}`);
          continue;
        }
        const key = item.key;
        data.key = key;
        this._normalizeSnapshotData("item", data);
        const hash = await Merge.hashData(data);
        snapshot.objects.item[key] = { hash, data };

        if (item.isAttachment() && item.isStoredFileAttachment()) {
          const fileInfo = await this._getStoredFileInfo(item, data);
          if (fileInfo) {
            snapshot.files[key] = fileInfo;
          }
        }
      }

      let collections = [];
      try {
        collections = Zotero.Collections.getByLibrary(this.libraryID, true, true);
      }
      catch (e) {
        this._log(`读取分类失败：${e.message}`);
      }
      if (collections.length) {
        try {
          await loadDataTypesChunked(Zotero.Collections, collections, ["relations"]);
        }
        catch (e) {
          this._log(`加载分类关联数据失败：${e.message}`);
        }
      }
      for (const collection of collections) {
        if (!collection || !collection.key) continue;
        const data = collection.toJSON({ mode: "full", includeVersion: false });
        data.key = collection.key;
        snapshot.objects.collection[collection.key] = {
          hash: await Merge.hashData(data),
          data
        };
      }

      let searches = [];
      try {
        searches = Zotero.Searches.getByLibrary(this.libraryID);
      }
      catch (e) {
        this._log(`读取保存搜索失败：${e.message}`);
      }
      if (searches.length) {
        try {
          await loadDataTypesChunked(Zotero.Searches, searches, ["conditions"]);
        }
        catch (e) {
          this._log(`加载保存搜索条件失败：${e.message}`);
        }
      }
      for (const search of searches) {
        if (!search || !search.key) continue;
        const data = search.toJSON({ mode: "full", includeVersion: false });
        data.key = search.key;
        this._normalizeSnapshotData("search", data);
        snapshot.objects.search[search.key] = {
          hash: await Merge.hashData(data),
          data
        };
      }

      let settingsEntries = null;
      try {
        if (typeof Zotero.SyncedSettings.getAll === "function") {
          settingsEntries = [];
          let settings;
          try {
            settings = Zotero.SyncedSettings.getAll(this.libraryID);
          }
          catch (e) {
            await Zotero.SyncedSettings.loadAll(this.libraryID);
            settings = Zotero.SyncedSettings.getAll(this.libraryID);
          }
          for (const [name, meta] of Object.entries(settings || {})) {
            if (meta && meta.value !== undefined) {
              settingsEntries.push([name, meta.value]);
            }
          }
        }
      }
      catch (e) {
        settingsEntries = null;
      }
      if (!settingsEntries) {
        try {
          const rows = await Zotero.DB.queryAsync(
            "SELECT setting, value FROM syncedSettings WHERE libraryID=?",
            this.libraryID
          );
          settingsEntries = [];
          for (const row of rows || []) {
            const name = row.setting;
            if (!this._isAllowedSetting(name)) continue;
            let value;
            try {
              value = JSON.parse(row.value);
            }
            catch (e) {
              continue;
            }
            if (value !== undefined) {
              settingsEntries.push([name, value]);
            }
          }
        }
        catch (e) {
          this._log(`读取同步设置失败：${e.message}`);
          settingsEntries = [];
        }
      }
      for (const [name, value] of settingsEntries) {
        const data = { value };
        snapshot.objects.setting[name] = {
          hash: await Merge.hashData(data),
          data
        };
      }

      return snapshot;
    }

    _normalizeSnapshotData(kind, data) {
      if (kind === "item") {
        if (Array.isArray(data.tags)) {
          data.tags = data.tags
            .map((tag) => {
              if (typeof tag === "string") return { tag, type: 0 };
              return { tag: String(tag.tag ?? ""), type: Number(tag.type) || 0 };
            })
            .sort((a, b) => (a.tag === b.tag ? a.type - b.type : (a.tag < b.tag ? -1 : 1)));
        }
        if (Array.isArray(data.collections)) {
          data.collections = data.collections.slice().sort();
        }
      }
      else if (kind === "search" && Array.isArray(data.conditions)) {
        data.conditions = data.conditions
          .map((condition) => ({
            condition: String(condition.condition || ""),
            operator: String(condition.operator || ""),
            value: condition.value === undefined || condition.value === null ? "" : String(condition.value)
          }))
          .sort((a, b) => {
            const sa = Util.canonicalJSON(a);
            const sb = Util.canonicalJSON(b);
            return sa === sb ? 0 : (sa < sb ? -1 : 1);
          });
      }
      return data;
    }

    _isAllowedSetting(name) {
      const allowed = [
        "attachmentRenameTemplate",
        "autoRenameFiles",
        "autoRenameFilesFileTypes",
        "feeds",
        "tagColors",
        "readerCustomThemes"
      ];
      if (allowed.includes(name)) return true;
      return /^lastPageIndex_(u|g[0-9]+)_[A-Z0-9]{8}$/.test(name)
        || /^lastRead_(g[0-9]+)_[A-Z0-9]{8}$/.test(name)
        || /^lastReadAloudPosition_(u|g[0-9]+)_[A-Z0-9]{8}$/.test(name);
    }

    async _getStoredFileInfo(item, data) {
      let filePath = false;
      try {
        filePath = await item.getFilePathAsync();
      }
      catch (e) {
        return null;
      }
      if (!filePath) {
        return null;
      }
      let stat;
      try {
        stat = await IOUtils.stat(filePath);
      }
      catch (e) {
        return null;
      }
      const mtime = Math.round(stat.lastModified);
      const cached = this.md5Cache[filePath];
      let md5 = null;
      if (cached && cached.size === stat.size && cached.mtime === mtime && cached.md5) {
        md5 = cached.md5;
      }
      else {
        try {
          md5 = await Zotero.Utilities.Internal.md5Async(filePath);
          this.md5Cache[filePath] = { size: stat.size, mtime, md5 };
        }
        catch (e) {
          this._log(`计算附件 ${item.key} 校验和失败：${e.message}`);
          return null;
        }
      }
      return {
        filename: data.filename || item.attachmentFilename || toPosixSafeFilename(PathUtils.filename(filePath)),
        contentType: data.contentType || item.attachmentContentType || "application/octet-stream",
        size: stat.size,
        md5,
        mtime
      };
    }

    async readFile(key) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(this.libraryID, key);
      if (!item || !item.isAttachment()) {
        throw new Util.ZmsError(`本地找不到附件条目 ${key}`, "ERR_LOCAL_FILE_MISSING");
      }
      const filePath = await item.getFilePathAsync();
      if (!filePath) {
        throw new Util.ZmsError(`本地附件文件不存在：${key}`, "ERR_LOCAL_FILE_MISSING");
      }
      return IOUtils.read(filePath);
    }

    async writeFile(key, info, bytes) {
      const item = await Zotero.Items.getByLibraryAndKeyAsync(this.libraryID, key);
      if (!item || !item.isAttachment()) {
        throw new Util.ZmsError(`无法写入附件，条目不存在：${key}`, "ERR_ATTACHMENT_NOT_FOUND");
      }
      const filename = toPosixSafeFilename(info.filename || item.attachmentFilename || `${key}.bin`);
      const contentType = info.contentType || item.attachmentContentType || "application/octet-stream";
      let dir;
      try {
        dir = Zotero.Attachments.getStorageDirectory(item).path;
      }
      catch (e) {
        throw new Util.ZmsError(`无法确定附件存储目录：${key}`, "ERR_STORAGE_DIR");
      }
      await IOUtils.makeDirectory(dir, { ignoreExisting: true });
      const destPath = PathUtils.join(dir, filename);
      const tmpPath = `${destPath}.zms-tmp`;
      await IOUtils.write(tmpPath, bytes);
      await IOUtils.move(tmpPath, destPath);

      const oldFilename = item.attachmentFilename;
      if (oldFilename && oldFilename !== filename) {
        try {
          await IOUtils.remove(PathUtils.join(dir, oldFilename), { ignoreAbsent: true });
        }
        catch (e) {}
      }

      if (item.attachmentFilename !== filename) {
        item.attachmentFilename = filename;
      }
      if (contentType && item.attachmentContentType !== contentType) {
        item.attachmentContentType = contentType;
      }
      item.attachmentSyncedHash = info.md5 || item.attachmentSyncedHash;
      item.attachmentSyncedModificationTime = info.mtime || item.attachmentSyncedModificationTime;
      await item.saveTx(ITEM_SAVE_OPTIONS);
      try {
        await Zotero.Notifier.trigger("refresh", "item", [item.id]);
      }
      catch (e) {}
    }

    _orderCollectionPuts(puts) {
      const byKey = new Map(puts.map(op => [op.key, op]));
      const ordered = [];
      const visiting = new Set();
      const visit = (op) => {
        if (!op || ordered.includes(op)) return;
        if (visiting.has(op.key)) {
          ordered.push(op);
          return;
        }
        visiting.add(op.key);
        const parentKey = op.data && op.data.parentCollection;
        if (parentKey && byKey.has(parentKey)) {
          visit(byKey.get(parentKey));
        }
        if (!ordered.includes(op)) {
          ordered.push(op);
        }
        visiting.delete(op.key);
      };
      for (const op of puts) visit(op);
      return ordered;
    }

    _itemPutLevel(op) {
      const data = op.data || {};
      if (data.itemType === "annotation") return 2;
      if (data.parentItem) return 1;
      return 0;
    }

    _itemDeleteLevel(op, data) {
      const itemData = data || {};
      if (itemData.itemType === "annotation") return 2;
      if (itemData.parentItem) return 1;
      return 0;
    }

    async applyChanges(ops) {
      const errors = [];
      const puts = ops.filter(op => op.op === "put");
      const deletes = ops.filter(op => op.op === "delete");

      const collectionPuts = this._orderCollectionPuts(puts.filter(op => op.kind === "collection"));
      const searchPuts = puts.filter(op => op.kind === "search");
      const settingPuts = puts.filter(op => op.kind === "setting");
      const itemPuts = puts
        .filter(op => op.kind === "item")
        .map((op, index) => ({ op, index, level: this._itemPutLevel(op) }))
        .sort((a, b) => a.level - b.level || a.index - b.index)
        .map(x => x.op);

      const itemDeletes = [];
      for (const op of deletes.filter(op => op.kind === "item")) {
        let data = null;
        try {
          const existing = await Zotero.Items.getByLibraryAndKeyAsync(this.libraryID, op.key);
          if (existing) {
            data = { itemType: existing.itemType, parentItem: existing.parentKey || false };
          }
        }
        catch (e) {}
        itemDeletes.push({ op, data });
      }
      itemDeletes.sort((a, b) => this._itemDeleteLevel(b.op, b.data) - this._itemDeleteLevel(a.op, a.data));
      const collectionDeletes = deletes.filter(op => op.kind === "collection");
      const searchDeletes = deletes.filter(op => op.kind === "search");
      const settingDeletes = deletes.filter(op => op.kind === "setting");

      for (const op of collectionPuts) {
        try {
          await this._applyCollectionPut(op);
        }
        catch (e) {
          errors.push(`分类 ${op.key}: ${e.message}`);
        }
      }
      for (const op of searchPuts) {
        try {
          await this._applySearchPut(op);
        }
        catch (e) {
          errors.push(`保存搜索 ${op.key}: ${e.message}`);
        }
      }
      for (const op of settingPuts) {
        try {
          await Zotero.SyncedSettings.set(this.libraryID, op.key, op.data.value, 0, true);
          try {
            await Zotero.SyncedSettings.onSyncDownload.trigger(
              this.libraryID,
              op.key,
              null,
              op.data.value,
              false
            );
          }
          catch (e) {}
        }
        catch (e) {
          errors.push(`设置 ${op.key}: ${e.message}`);
        }
      }
      for (const op of itemPuts) {
        try {
          await this._applyItemPut(op);
        }
        catch (e) {
          errors.push(`${op.data && op.data.itemType || "item"} ${op.key}: ${e.message}`);
        }
      }

      for (const entry of itemDeletes) {
        const op = entry.op;
        try {
          const item = await Zotero.Items.getByLibraryAndKeyAsync(this.libraryID, op.key);
          if (item) {
            await item.eraseTx({ skipEditCheck: true });
          }
        }
        catch (e) {
          errors.push(`删除条目 ${op.key}: ${e.message}`);
        }
      }
      for (const op of collectionDeletes) {
        try {
          const collection = Zotero.Collections.getByLibraryAndKey(this.libraryID, op.key);
          if (collection) {
            await collection.eraseTx({ skipEditCheck: true });
          }
        }
        catch (e) {
          errors.push(`删除分类 ${op.key}: ${e.message}`);
        }
      }
      for (const op of searchDeletes) {
        try {
          const search = Zotero.Searches.getByLibraryAndKey(this.libraryID, op.key);
          if (search) {
            await search.eraseTx({ skipEditCheck: true });
          }
        }
        catch (e) {
          errors.push(`删除保存搜索 ${op.key}: ${e.message}`);
        }
      }
      for (const op of settingDeletes) {
        try {
          await Zotero.SyncedSettings.clear(this.libraryID, op.key);
        }
        catch (e) {
          errors.push(`删除设置 ${op.key}: ${e.message}`);
        }
      }

      if (errors.length) {
        throw new Util.ZmsError(
          `本地应用远端变更时有 ${errors.length} 项失败：${errors.slice(0, 3).join("；")}`,
          "ERR_APPLY_LOCAL",
          { errors }
        );
      }
    }

    async _applyCollectionPut(op) {
      let collection = Zotero.Collections.getByLibraryAndKey(this.libraryID, op.key);
      if (!collection) {
        collection = new Zotero.Collection();
        collection.libraryID = this.libraryID;
        collection.key = op.key;
        await collection.loadPrimaryData();
      }
      await Zotero.Collections.loadDataTypes([collection], ["relations"]);
      collection.fromJSON(op.data, { strict: false });
      await collection.saveTx({
        skipEditCheck: true,
        skipSelect: true,
        notifierData: { skipAutoSync: true }
      });
    }

    async _applySearchPut(op) {
      let search = Zotero.Searches.getByLibraryAndKey(this.libraryID, op.key);
      if (!search) {
        search = new Zotero.Search();
        search.libraryID = this.libraryID;
        search.key = op.key;
        await search.loadPrimaryData();
      }
      await Zotero.Searches.loadDataTypes([search], ["conditions"]);
      const data = Object.assign({}, op.data);
      if (!Array.isArray(data.conditions)) {
        data.conditions = [];
      }
      search.fromJSON(data, { strict: false });
      await search.saveTx({
        skipEditCheck: true,
        skipSelect: true,
        notifierData: { skipAutoSync: true }
      });
    }

    async _applyItemPut(op) {
      const data = Object.assign({}, op.data);
      let item = await Zotero.Items.getByLibraryAndKeyAsync(this.libraryID, op.key);
      let oldFilename = null;
      let oldDir = null;
      if (item) {
        if (item.isAttachment()) {
          oldFilename = item.attachmentFilename || null;
          if (item.isStoredFileAttachment()) {
            try {
              oldDir = Zotero.Attachments.getStorageDirectory(item).path;
            }
            catch (e) {}
          }
        }
      }
      else {
        if (!data.itemType) {
          throw new Error("缺少 itemType");
        }
        item = new Zotero.Item(data.itemType);
        item.libraryID = this.libraryID;
        item.key = op.key;
        await item.loadPrimaryData();
      }
      if (item.id) {
        await Zotero.Items.loadDataTypes([item], ITEM_JSON_DATA_TYPES);
      }
      delete data.key;
      delete data.version;
      item.fromJSON(data, { strict: false });
      await item.saveTx(ITEM_SAVE_OPTIONS);

      if (oldFilename && item.isAttachment() && item.isStoredFileAttachment() && oldDir) {
        const newFilename = item.attachmentFilename;
        if (newFilename && newFilename !== oldFilename) {
          const oldPath = PathUtils.join(oldDir, oldFilename);
          const newPath = PathUtils.join(oldDir, newFilename);
          try {
            if (await IOUtils.exists(oldPath) && !(await IOUtils.exists(newPath))) {
              await IOUtils.move(oldPath, newPath, { noOverwrite: true });
            }
          }
          catch (e) {
            this._log(`重命名附件文件失败 ${op.key}: ${e.message}`);
          }
        }
      }
    }
  }

  return { ZoteroLibrary };
});
