"use strict";

const crypto = require("node:crypto");
const Util = require("../addon/content/lib/util.js");
const Merge = require("../addon/content/lib/merge.js");

function md5Hex(bytes) {
  return crypto.createHash("md5").update(Buffer.from(bytes)).digest("hex");
}

function makeItem(key, title, extra = {}) {
  return Object.assign({
    key,
    itemType: "journalArticle",
    title,
    tags: [],
    collections: [],
    relations: {},
    dateAdded: "2026-01-01T00:00:00Z",
    dateModified: "2026-01-01T00:00:00Z",
    deleted: false
  }, extra);
}

function makeAttachment(key, parentItem, filename, extra = {}) {
  return Object.assign({
    key,
    itemType: "attachment",
    parentItem,
    linkMode: "imported_file",
    filename,
    contentType: "application/pdf",
    tags: [],
    relations: {},
    dateAdded: "2026-01-01T00:00:00Z",
    dateModified: "2026-01-01T00:00:00Z",
    deleted: false
  }, extra);
}

function makeCollection(key, name, extra = {}) {
  return Object.assign({
    key,
    name,
    parentCollection: false,
    relations: {},
    dateAdded: "2026-01-01T00:00:00Z",
    dateModified: "2026-01-01T00:00:00Z"
  }, extra);
}

function makeSearch(key, name, extra = {}) {
  return Object.assign({
    key,
    name,
    conditions: [],
    relations: {},
    dateAdded: "2026-01-01T00:00:00Z",
    dateModified: "2026-01-01T00:00:00Z"
  }, extra);
}

class MemoryStore {
  constructor() {
    this.data = new Map();
    this.counter = 0;
    this.beforePut = null;
  }

  async get(path) {
    const entry = this.data.get(path);
    if (!entry) return null;
    return {
      bytes: new Uint8Array(entry.bytes),
      etag: entry.etag
    };
  }

  async head(path) {
    const entry = this.data.get(path);
    if (!entry) return { exists: false, etag: null, size: null };
    return { exists: true, etag: entry.etag, size: entry.bytes.length };
  }

  async put(path, bytes, options = {}) {
    if (this.beforePut) {
      await this.beforePut(this, path, bytes, options);
    }
    const existing = this.data.get(path);
    if (options.ifMatch) {
      const expected = Util.normalizeEtag(options.ifMatch);
      if (!existing || existing.etag !== expected) {
        throw new Util.PreconditionFailedError();
      }
    }
    if (options.ifNoneMatch === "*" && existing) {
      throw new Util.PreconditionFailedError();
    }
    const etag = `etag-${++this.counter}`;
    this.data.set(path, { bytes: Uint8Array.from(bytes), etag });
    return { etag };
  }

  async delete(path) {
    this.data.delete(path);
  }

  async test() {
    return true;
  }
}

class MemoryLocal {
  constructor() {
    this.objects = Merge.emptyObjects();
    this.files = new Map();
    this.snapshotCalls = 0;
  }

  setObject(kind, key, data) {
    this.objects[kind][key] = JSON.parse(JSON.stringify(data));
  }

  removeObject(kind, key) {
    delete this.objects[kind][key];
  }

  setFile(attachmentKey, bytes, options = {}) {
    const copy = Uint8Array.from(bytes);
    const md5 = md5Hex(copy);
    this.files.set(attachmentKey, {
      bytes: copy,
      info: {
        filename: options.filename || `${attachmentKey}.pdf`,
        contentType: options.contentType || "application/pdf",
        size: copy.length,
        md5,
        mtime: options.mtime ?? 1700000000000
      }
    });
  }

  async snapshot() {
    this.snapshotCalls++;
    const snapshot = Merge.emptySnapshot();
    for (const kind of Merge.KINDS) {
      for (const [key, data] of Object.entries(this.objects[kind])) {
        const copy = JSON.parse(JSON.stringify(data));
        snapshot.objects[kind][key] = {
          hash: await Merge.hashData(copy),
          data: copy
        };
      }
    }
    for (const [key, file] of this.files.entries()) {
      const item = this.objects.item[key];
      if (!item) continue;
      const data = item;
      if (!(data.itemType === "attachment" && Merge.STORED_LINK_MODES.has(data.linkMode) && data.filename)) {
        continue;
      }
      snapshot.files[key] = {
        filename: data.filename || item.filename,
        contentType: data.contentType || file.info.contentType,
        size: file.bytes.length,
        md5: md5Hex(file.bytes),
        mtime: file.info.mtime
      };
    }
    return snapshot;
  }

  async applyChanges(ops) {
    for (const op of ops) {
      if (op.op === "put") {
        this.setObject(op.kind, op.key, op.data);
      } else if (op.op === "delete") {
        this.removeObject(op.kind, op.key);
      }
    }
  }

  async readFile(key) {
    const file = this.files.get(key);
    if (!file) {
      throw new Error(`Local file missing: ${key}`);
    }
    return Uint8Array.from(file.bytes);
  }

  async writeFile(key, info, bytes) {
    const copy = Uint8Array.from(bytes);
    this.files.set(key, {
      bytes: copy,
      info: {
        filename: info.filename,
        contentType: info.contentType,
        size: copy.length,
        md5: md5Hex(copy),
        mtime: info.mtime ?? 1700000000000
      }
    });
  }
}

function recordChoice(choice) {
  const calls = [];
  const resolver = async (conflict) => {
    calls.push(conflict);
    return typeof choice === "function" ? choice(conflict, calls.length - 1) : choice;
  };
  resolver.calls = calls;
  return resolver;
}

module.exports = {
  md5Hex,
  makeItem,
  makeAttachment,
  makeCollection,
  makeSearch,
  MemoryStore,
  MemoryLocal,
  recordChoice
};
