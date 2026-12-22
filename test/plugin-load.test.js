"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const fsp = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("service startup loads config, registers pane/menu/observer and preserves deviceId", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "zms-plugin-test-"));
  let registeredPane = null;
  let registeredMenu = null;
  let observedTypes = null;
  let observerId = null;
  let unregisteredObserver = null;

  global.IOUtils = {
    async exists(p) {
      try {
        await fs.access(p);
        return true;
      }
      catch (e) {
        return false;
      }
    },
    async makeDirectory(p, options = {}) {
      await fs.mkdir(p, { recursive: !!options.ignoreExisting });
    },
    async read(p) {
      return new Uint8Array(await fs.readFile(p));
    },
    async write(p, data) {
      await fs.writeFile(p, Buffer.from(data));
    },
    async move(src, dst, options = {}) {
      if (options.noOverwrite) {
        await fs.copyFile(src, dst, fsp.constants.COPYFILE_EXCL);
        await fs.rm(src);
      }
      else {
        await fs.rename(src, dst);
      }
    },
    async remove(p, options = {}) {
      await fs.rm(p, { recursive: !!options.recursive, force: !!options.ignoreAbsent });
    },
    async stat(p) {
      const st = await fs.stat(p);
      return { size: st.size, lastModified: st.mtimeMs };
    }
  };
  global.PathUtils = {
    join: (...parts) => path.join(...parts),
    filename: p => path.basename(p)
  };
  global.Services = { prompt: {} };
  global.Zotero = {
    version: "10.0.11",
    VersionHeader: {
      getPlainFirefoxUA: () => "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"
    },
    Libraries: { userLibraryID: 1 },
    Prefs: { get: () => undefined },
    DataDirectory: { dir: tmpDir },
    Notifier: {
      registerObserver(ref, types, id) {
        observedTypes = types;
        observerId = id;
      },
      unregisterObserver(id) {
        unregisteredObserver = id;
      },
      async trigger() {}
    },
    PreferencePanes: {
      async register(options) {
        registeredPane = options;
        return options.id;
      },
      unregister() {}
    },
    MenuManager: {
      registerMenu(options) {
        registeredMenu = options;
        return "menu-id";
      },
      unregisterMenu() {}
    },
    debug() {},
    logError(e) { console.error(e); },
    getMainWindow() { return null; }
  };

  try {
    const mod = require("../addon/content/service.js");
    const service = mod.service;
    assert.ok(service);
    assert.equal(global.Zotero.ZoteroMultiSync, service);

    await service.startup({
      pluginID: "zotero-multisync@test",
      version: "0.1.0",
      rootURI: "file:///tmp/plugin/"
    });

    assert.ok(observerId);
    assert.ok(observedTypes.includes("item"));
    assert.ok(registeredPane);
    assert.equal(registeredPane.pluginID, "zotero-multisync@test");
    assert.equal(registeredPane.src, "file:///tmp/plugin/content/preferences.xhtml");
    // The pane carries no sandbox script: its root element calls
    // Zotero.ZoteroMultiSync.onPrefsLoad(window) from an inline attribute, which
    // runs in the chrome window's compartment (same pattern as other plugins).
    assert.equal(registeredPane.scripts, undefined);
    assert.ok(registeredMenu);
    assert.equal(registeredMenu.target, "main/menubar/tools");
    assert.equal(registeredMenu.menus[0].l10nID, "zotero-multisync-menu-sync");

    const configPath = path.join(tmpDir, "zotero-multisync", "config.json");
    const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
    assert.ok(saved.deviceId);
    const originalDeviceId = saved.deviceId;

    const updated = await service.saveConfig({
      autoSync: false,
      intervalMinutes: 15,
      prefix: "custom-prefix",
      primary: { type: "webdav", name: "main", url: "https://example.com/dav/", username: "u", password: "p" },
      backups: []
    });
    assert.equal(updated.deviceId, originalDeviceId);
    assert.equal(updated.intervalMinutes, 15);
    assert.equal(updated.prefix, "custom-prefix");
    assert.equal(updated.autoSync, false);

    const status = service.getStatus();
    assert.equal(status.config.primary.name, "main");
    assert.equal(status.syncing, false);

    const cstStore = service.createStore({
      type: "cstcloud",
      name: "",
      url: "",
      username: "u",
      password: "p"
    });
    assert.equal(cstStore.name, "中国科技云数据胶囊");
    assert.equal(cstStore.baseUrl, "https://data.cstcloud.cn/dav/");
    assert.equal(
      service._getUserAgent(),
      "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Zotero/10.0.11"
    );

    // Password import: Zotero login manager entry with a different username is still usable
    global.Zotero.OSKeyStore = {
      isEncrypted: (value) => value === "enc:v1",
      decrypt: async () => "plain-secret"
    };
    let loginQueries = [];
    let savedUsername = "other-account";
    global.Zotero.Prefs = {
      get: (key) => {
        if (key === "sync.storage.url") return "https://openapi.eyun.360.cn/dav";
        if (key === "sync.storage.username") return "360-user";
        if (key === "sync.storage.protocol") return "webdav";
        return undefined;
      }
    };
    global.Services.logins = {
      async searchLoginsAsync(query) {
        loginQueries.push(query);
        if (query.httpRealm === "Zotero Storage Server (encrypted)") {
          return [{
            guid: "g1",
            username: savedUsername,
            httpRealm: "Zotero Storage Server (encrypted)",
            password: "enc:v1"
          }];
        }
        return [];
      }
    };
    // A different account's saved password must never be reused.
    assert.equal(await service._readZoteroWebdavPassword("360-user"), "");
    savedUsername = "360-user";
    assert.equal(await service._readZoteroWebdavPassword("360-user"), "plain-secret");

    const description = service._describeConflict({
      type: "object",
      kind: "item",
      key: "ITEM0001",
      local: { live: true, hash: "a" },
      remote: { live: true, hash: "b" },
      localData: { title: "本机标题", dateModified: "2026-01-01T00:00:00Z" },
      remoteData: { title: "主源标题", dateModified: "2026-01-02T00:00:00Z" }
    });
    assert.match(description, /本机标题|本机：/);
    assert.match(description, /2026-01-02/);

    const fileDescription = service._describeConflict({
      type: "file",
      kind: "attachment",
      key: "ATTACH01",
      localFile: { filename: "a.pdf", size: 10, md5: "0123456789abcdef" },
      remoteFile: { filename: "a.pdf", size: 12, md5: "fedcba9876543210" },
      itemData: { filename: "a.pdf" }
    });
    assert.match(fileDescription, /附件文件/);
    assert.match(fileDescription, /0123456789/);

    await service.shutdown();
    assert.ok(unregisteredObserver && unregisteredObserver.startsWith("zotero-multisync-"));
    assert.equal(global.Zotero.ZoteroMultiSync, undefined);
  }
  finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
