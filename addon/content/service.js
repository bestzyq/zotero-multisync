(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(
      require("./lib/util.js"),
      require("./lib/http.js"),
      require("./lib/cloud360.js"),
      require("./lib/merge.js"),
      require("./lib/repo.js"),
      require("./lib/webdav.js"),
      require("./lib/s3.js"),
      require("./zotero-adapter.js")
    );
  }
  else {
    root.ZMS = root.ZMS || {};
    root.ZMS.MultiSyncService = factory(
      root.ZMS.Util,
      root.ZMS.Http,
      root.ZMS.Cloud360,
      root.ZMS.Merge,
      root.ZMS.Repo,
      root.ZMS.WebDav,
      root.ZMS.S3,
      root.ZMS.ZoteroLibrary
    );
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util, Http, Cloud360, Merge, Repo, WebDav, S3, ZoteroLibrary) {
  "use strict";

  const CONFIG_DIR_NAME = "zotero-multisync";
  const NOTIFIER_TYPES = ["item", "collection", "search", "setting", "collection-item", "item-tag"];
  const MAX_LOGS = 200;

  function stripHtml(text) {
    return String(text || "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  }

  function formatFileInfo(info) {
    if (!info) return "无文件";
    const md5 = String(info.md5 || "").slice(0, 10);
    return `${info.filename || "未命名"}（${info.size ?? "?"} 字节，MD5 ${md5}…）`;
  }

  function describeState(state, data) {
    if (!state) return "不存在";
    if (state.live === false) return "已删除";
    if (!state.live) return "不存在";
    if (data && data.dateModified) {
      return `已修改（修改时间 ${data.dateModified}）`;
    }
    return "已修改";
  }

  class MultiSyncService {
    constructor() {
      this.pluginID = "zotero-multisync@bestzyq.dev";
      this.version = "0.3.3";
      this.rootURI = "";
      this.config = null;
      this.state = null;
      this.lastSync = null;
      this.lastSummary = "";
      this.lastError = null;
      this.currentPhase = "";
      this._logs = [];
      this._syncPromise = null;
      this._applying = false;
      this._releaseTimer = null;
      this._debounceTimer = null;
      this._intervalTimer = null;
      this._observerID = null;
      this._menuID = null;
      this._prefPaneID = null;
      this._boundWindows = new Map();
      this._instanceId = Util.randomUUID();
      this._conflictDefault = null;
      this.cloud360 = null;
      this.cloud360Status = { loggedIn: false, externalSession: false };
    }

    _settingsDir() {
      return PathUtils.join(Zotero.DataDirectory.dir, CONFIG_DIR_NAME);
    }

    _configPath() {
      return PathUtils.join(this._settingsDir(), "config.json");
    }

    _statePath() {
      return PathUtils.join(this._settingsDir(), "state.json");
    }

    _session360Path() {
      return PathUtils.join(this._settingsDir(), "360-session.json");
    }

    async _ensureDir() {
      await IOUtils.makeDirectory(this._settingsDir(), { ignoreExisting: true });
    }

    async _readJson(path, fallback) {
      try {
        if (!(await IOUtils.exists(path))) {
          return fallback;
        }
        const bytes = await IOUtils.read(path);
        return JSON.parse(Util.utf8Decode(bytes));
      }
      catch (e) {
        this.addLog(`读取 ${PathUtils.filename(path)} 失败：${e.message}`);
        return fallback;
      }
    }

    async _writeJson(path, value) {
      await this._ensureDir();
      const tmpPath = `${path}.tmp`;
      await IOUtils.write(tmpPath, Util.utf8Encode(JSON.stringify(value, null, 2)));
      try {
        await IOUtils.move(tmpPath, path, { noOverwrite: false });
      }
      catch (e) {
        try {
          await IOUtils.remove(path, { ignoreAbsent: true });
        }
        catch (e2) {}
        await IOUtils.move(tmpPath, path);
      }
    }

    _defaultConfig() {
      let autoSync = true;
      let intervalMinutes = 10;
      let prefix = "zotero-multisync";
      try {
        autoSync = !!Zotero.Prefs.get("multisync.autoSync");
        intervalMinutes = Number(Zotero.Prefs.get("multisync.intervalMinutes")) || 10;
        prefix = Zotero.Prefs.get("multisync.prefix") || "zotero-multisync";
      }
      catch (e) {}
      return {
        deviceId: Util.randomUUID(),
        prefix,
        autoSync,
        intervalMinutes,
        primary: null,
        backups: []
      };
    }

    async loadConfig() {
      const defaults = this._defaultConfig();
      const stored = await this._readJson(this._configPath(), null);
      this.config = Object.assign(defaults, stored || {});
      if (!this.config.deviceId) {
        this.config.deviceId = Util.randomUUID();
      }
      if (!Array.isArray(this.config.backups)) {
        this.config.backups = [];
      }
      if (!this.config.prefix) {
        this.config.prefix = "zotero-multisync";
      }
      return this.config;
    }

    async loadState() {
      const stored = await this._readJson(this._statePath(), null);
      const base = stored && stored.base && stored.base.objects
        ? stored.base
        : Merge.emptyBase();
      this.state = {
        base,
        md5Cache: (stored && stored.md5Cache) || {}
      };
      this.lastSync = (stored && stored.lastSync) || null;
      this.lastSummary = (stored && stored.lastSummary) || "";
      return this.state;
    }

    async saveState() {
      if (!this.state) return;
      await this._writeJson(this._statePath(), {
        base: this.state.base,
        md5Cache: this.state.md5Cache || {},
        lastSync: this.lastSync,
        lastSummary: this.lastSummary
      });
    }

    async saveConfig(config) {
      const prevDeviceId = (this.config && this.config.deviceId) || null;
      const next = Object.assign(this._defaultConfig(), config || {});
      if (!config || !config.deviceId) {
        next.deviceId = prevDeviceId || next.deviceId;
      }
      if (!next.prefix) {
        next.prefix = "zotero-multisync";
      }
      next.intervalMinutes = Math.max(1, Number(next.intervalMinutes) || 10);
      next.autoSync = !!next.autoSync;
      if (!Array.isArray(next.backups)) {
        next.backups = [];
      }
      this.config = next;
      await this._writeJson(this._configPath(), this.config);
      this._rescheduleAutoTimer();
      return this.config;
    }

    async startup(meta = {}) {
      this.pluginID = meta.pluginID || this.pluginID;
      this.version = meta.version || this.version;
      this.rootURI = meta.rootURI || this.rootURI;

      await this.loadConfig();
      await this.loadState();
      try {
        await this._autoFill360Passwords();
      }
      catch (e) {}
      await this.saveConfig(this.config);
      try {
        await this._refresh360StatusCache();
      }
      catch (e) {}

      this._observerID = `zotero-multisync-${this._instanceId}`;
      Zotero.Notifier.registerObserver(this, NOTIFIER_TYPES, this._observerID);

      try {
        const base = this.rootURI || "";
        this._prefPaneID = await Zotero.PreferencePanes.register({
          pluginID: this.pluginID,
          id: `zotero-multisync-pane-${this._instanceId}`,
          label: "多源同步",
          src: base + "content/preferences.xhtml",
          scripts: [base + "content/preferences.js"],
          stylesheets: [base + "content/preferences.css"]
        });
      }
      catch (e) {
        Zotero.logError(e);
        this.addLog(`注册设置面板失败：${e.message}`);
      }

      this._registerMenu();
      this._rescheduleAutoTimer();
      try {
        if (typeof Zotero.getMainWindows === "function") {
          for (const win of Zotero.getMainWindows()) {
            this.onMainWindowLoad(win);
          }
        }
      }
      catch (e) {}
      this.addLog(`插件已启动，设备 ID ${this.config.deviceId.slice(0, 8)}`);
    }

    _registerMenu() {
      try {
        if (!Zotero.MenuManager || typeof Zotero.MenuManager.registerMenu !== "function") {
          return;
        }
        this._menuID = Zotero.MenuManager.registerMenu({
          menuID: `zotero-multisync-sync-${this._instanceId}`,
          pluginID: this.pluginID,
          target: "main/menubar/tools",
          menus: [
            {
              menuType: "menuitem",
              l10nID: "zotero-multisync-menu-sync",
              onCommand: () => {
                this.syncNow({ manual: true }).catch(e => this._alertError(e));
              }
            }
          ]
        });
      }
      catch (e) {
        Zotero.logError(e);
      }
    }

    onMainWindowLoad(window) {
      try {
        if (window && window.MozXULElement) {
          window.MozXULElement.insertFTLIfNeeded("zotero-multisync.ftl");
        }
      }
      catch (e) {}
      try {
        this._bindSyncButton(window);
      }
      catch (e) {
        try { Zotero.logError(e); } catch (e2) {}
      }
    }

    onMainWindowUnload(window) {
      try {
        const link = window.document.querySelector('link[href="zotero-multisync.ftl"]');
        if (link) link.remove();
      }
      catch (e) {}
      try {
        this._restoreSyncButton(window);
      }
      catch (e) {}
    }

    _bindSyncButton(window) {
      if (!window || !window.document) return;
      try {
        if (window.closed) return;
      }
      catch (e) {
        return;
      }
      if (this._boundWindows.has(window)) return;
      const doc = window.document;
      const current = doc.getElementById("zotero-tb-sync");
      if (!current || !current.parentNode) return;
      const currentTooltip = current.querySelector("tooltip");
      const nativeTooltipId = (currentTooltip
        && (currentTooltip.getAttribute("data-zms-native-id") || currentTooltip.id))
        || "zotero-tb-sync-tooltip";
      const nativeCommand = current.getAttribute("oncommand")
        || current.getAttribute("data-zms-orig-oncommand")
        || "ZoteroPane.sync()";

      // Replace the native button with a clone. Listeners left on the old node by
      // a previous plugin version (whose sandbox may already be dead) are detached
      // with it, so a hot upgrade can't leave "can't access dead object" handlers.
      const button = current.cloneNode(true);
      button.removeAttribute("oncommand");
      button.removeAttribute("status");
      try {
        button.oncommand = null;
      }
      catch (e) {}
      const tooltip = button.querySelector("tooltip");
      const labelEl = button.querySelector("#zotero-tb-sync-label");
      const statusEl = button.querySelector("#zotero-tb-sync-status");
      const lastSyncEl = button.querySelector("#zotero-tb-sync-last-sync");
      const messagesEl = tooltip ? tooltip.querySelector(".sync-button-tooltip-messages") : null;

      const setOrig = (name, value) => {
        const attr = `data-zms-orig-${name}`;
        if (!button.hasAttribute(attr)) {
          button.setAttribute(attr, value === null || value === undefined ? "" : String(value));
        }
      };
      const currentLabel = current.querySelector("#zotero-tb-sync-label");
      const currentStatus = current.querySelector("#zotero-tb-sync-status");
      const currentLastSync = current.querySelector("#zotero-tb-sync-last-sync");
      const currentMessages = currentTooltip
        ? currentTooltip.querySelector(".sync-button-tooltip-messages")
        : null;
      setOrig("oncommand", nativeCommand);
      setOrig("aria-label", current.getAttribute("aria-label"));
      setOrig("label-value", currentLabel ? currentLabel.value : "");
      setOrig("tooltip-show", currentTooltip
        ? currentTooltip.getAttribute("onpopupshowing")
          || currentTooltip.getAttribute("data-zms-orig-tooltip-show")
        : "");
      setOrig("tooltip-hide", currentTooltip
        ? currentTooltip.getAttribute("onpopuphiding")
          || currentTooltip.getAttribute("data-zms-orig-tooltip-hide")
        : "");
      setOrig("status-class", currentStatus ? currentStatus.getAttribute("class") : "");
      setOrig("status-hidden", currentStatus ? currentStatus.hidden : true);
      setOrig("last-class", currentLastSync ? currentLastSync.getAttribute("class") : "");
      setOrig("msg-class", currentMessages ? currentMessages.getAttribute("class") : "");

      button.setAttribute("data-zms-owner", this._instanceId);
      if (tooltip) {
        if (!tooltip.hasAttribute("data-zms-native-id")) {
          tooltip.setAttribute("data-zms-native-id", nativeTooltipId);
        }
        // A different id keeps a stale document tooltip listener from an older build
        // matching the new tooltip during the first hot upgrade.
        tooltip.id = `${nativeTooltipId}-zms`;
        tooltip.removeAttribute("onpopupshowing");
        tooltip.removeAttribute("onpopuphiding");
      }
      // Prevent Zotero.Sync.Runner.registerSyncStatus() from capturing our labels
      if (statusEl) statusEl.removeAttribute("class");
      if (lastSyncEl) lastSyncEl.removeAttribute("class");
      if (messagesEl) messagesEl.removeAttribute("class");

      const instanceId = this._instanceId;
      const onCommand = (event) => {
        try {
          if (button.getAttribute("data-zms-owner") !== instanceId) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          this.syncNow({ manual: true }).catch(e => this._alertError(e));
        }
        catch (e) {
          try {
            Zotero.debug("[Zotero MultiSync] toolbar command failed: " + (e.message || e));
          }
          catch (e2) {}
        }
      };
      const onTooltipShowing = (event) => {
        try {
          if (button.getAttribute("data-zms-owner") !== instanceId) return;
          event.stopImmediatePropagation();
          this._updateSyncButton(window);
        }
        catch (e) {}
      };
      button.addEventListener("command", onCommand);
      if (tooltip) tooltip.addEventListener("popupshowing", onTooltipShowing);

      current.parentNode.replaceChild(button, current);
      this._boundWindows.set(window, {
        button,
        tooltip,
        labelEl,
        statusEl,
        lastSyncEl,
        messagesEl,
        onCommand,
        onTooltipShowing
      });
      this._updateSyncButton(window);
    }

    _restoreSyncButton(window) {
      const rec = this._boundWindows.get(window);
      if (!rec) return;
      this._boundWindows.delete(window);
      const {
        button,
        tooltip,
        labelEl,
        statusEl,
        lastSyncEl,
        messagesEl,
        onCommand,
        onTooltipShowing
      } = rec;
      if (!button) return;
      try {
        button.removeEventListener("command", onCommand);
        if (tooltip) tooltip.removeEventListener("popupshowing", onTooltipShowing);
      }
      catch (e) {}
      let owner = null;
      try {
        owner = button.getAttribute("data-zms-owner");
      }
      catch (e) {
        return;
      }
      if (owner !== this._instanceId) return;
      try {
        button.removeAttribute("status");
        button.removeAttribute("data-zms-owner");
        const origCommand = button.getAttribute("data-zms-orig-oncommand");
        button.setAttribute("oncommand", origCommand || "ZoteroPane.sync()");
        if (tooltip) {
          const nativeId = tooltip.getAttribute("data-zms-native-id") || "zotero-tb-sync-tooltip";
          tooltip.id = nativeId;
          tooltip.removeAttribute("data-zms-native-id");
          const show = button.getAttribute("data-zms-orig-tooltip-show");
          const hide = button.getAttribute("data-zms-orig-tooltip-hide");
          if (show) tooltip.setAttribute("onpopupshowing", show);
          if (hide) tooltip.setAttribute("onpopuphiding", hide);
        }
        if (labelEl) labelEl.value = button.getAttribute("data-zms-orig-label-value") || "";
        const aria = button.getAttribute("data-zms-orig-aria-label");
        if (aria) button.setAttribute("aria-label", aria);
        else button.removeAttribute("aria-label");
        if (statusEl) {
          statusEl.setAttribute("class", button.getAttribute("data-zms-orig-status-class") || "");
          statusEl.hidden = button.getAttribute("data-zms-orig-status-hidden") !== "false";
          statusEl.value = "";
        }
        if (lastSyncEl) {
          lastSyncEl.setAttribute("class", button.getAttribute("data-zms-orig-last-class") || "");
          lastSyncEl.value = "";
        }
        if (messagesEl) {
          messagesEl.setAttribute("class", button.getAttribute("data-zms-orig-msg-class") || "");
          messagesEl.textContent = "";
        }
        for (const attr of [
          "data-zms-orig-oncommand",
          "data-zms-orig-aria-label",
          "data-zms-orig-label-value",
          "data-zms-orig-tooltip-show",
          "data-zms-orig-tooltip-hide",
          "data-zms-orig-status-class",
          "data-zms-orig-status-hidden",
          "data-zms-orig-last-class",
          "data-zms-orig-msg-class"
        ]) {
          button.removeAttribute(attr);
        }
      }
      catch (e) {}
    }

    _updateSyncButton(window) {
      try {
        if (window.closed) return;
      }
      catch (e) {
        return;
      }
      const rec = this._boundWindows.get(window);
      if (!rec) return;
      const { button, labelEl, statusEl, lastSyncEl, messagesEl } = rec;
      if (!button || button.getAttribute("data-zms-owner") !== this._instanceId) return;
      const labelText = "多源同步";
      if (labelEl) labelEl.value = labelText;
      button.setAttribute("aria-label", labelText);
      const syncing = !!this._syncPromise;
      if (syncing) {
        button.setAttribute("status", "animate");
      }
      else {
        button.removeAttribute("status");
      }
      let statusText = "";
      let showStatus = false;
      if (syncing) {
        statusText = "正在同步多源存储…" + (this.currentPhase ? "（" + this.currentPhase + "）" : "");
        showStatus = true;
      }
      else if (this.lastError) {
        statusText = "上次同步失败：" + (this.lastError.message || this.lastError);
        showStatus = true;
      }
      if (statusEl) {
        statusEl.value = statusText;
        statusEl.hidden = !showStatus;
      }
      if (lastSyncEl) {
        lastSyncEl.value = this.lastSync
          ? `上次同步（${Util.formatLocalTimestamp(this.lastSync)}）：${this.lastSummary || ""}`
          : "尚未同步";
      }
      if (messagesEl) {
        messagesEl.textContent = "";
      }
    }

    _updateSyncButtons() {
      let windows = [];
      try {
        if (typeof Zotero.getMainWindows === "function") {
          windows = Zotero.getMainWindows() || [];
        }
      }
      catch (e) {
        windows = [];
      }
      for (const window of windows) {
        try {
          this._updateSyncButton(window);
        }
        catch (e) {}
      }
    }

    async shutdown() {
      try {
        if (this.cloud360) this.cloud360.stop();
      }
      catch (e) {}
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
        this._debounceTimer = null;
      }
      if (this._intervalTimer) {
        clearInterval(this._intervalTimer);
        this._intervalTimer = null;
      }
      if (this._releaseTimer) {
        clearTimeout(this._releaseTimer);
        this._releaseTimer = null;
      }
      if (this._observerID) {
        try {
          Zotero.Notifier.unregisterObserver(this._observerID);
        }
        catch (e) {}
        this._observerID = null;
      }
      if (this._menuID) {
        try {
          Zotero.MenuManager.unregisterMenu(this._menuID);
        }
        catch (e) {}
        this._menuID = null;
      }
      if (this._prefPaneID) {
        try {
          Zotero.PreferencePanes.unregister(this._prefPaneID);
        }
        catch (e) {}
        this._prefPaneID = null;
      }
      const restoreWindows = new Set();
      try {
        if (typeof Zotero.getMainWindows === "function") {
          for (const window of Zotero.getMainWindows() || []) restoreWindows.add(window);
        }
      }
      catch (e) {}
      for (const window of this._boundWindows.keys()) restoreWindows.add(window);
      for (const window of restoreWindows) {
        try {
          this._restoreSyncButton(window);
        }
        catch (e) {}
      }
      // Only clear the global if it still points to this instance. During an in-place
      // plugin upgrade the old scope's shutdown() can run after the new scope has already
      // replaced Zotero.ZoteroMultiSync; deleting it then would leave the new plugin
      // running without a service object (settings pane stuck on static markup).
      if (Zotero.ZoteroMultiSync === this) {
        try {
          delete Zotero.ZoteroMultiSync;
        }
        catch (e) {
          if (Zotero.ZoteroMultiSync === this) Zotero.ZoteroMultiSync = undefined;
        }
      }
    }

    _rescheduleAutoTimer() {
      if (this._intervalTimer) {
        clearInterval(this._intervalTimer);
        this._intervalTimer = null;
      }
      if (!this.config || !this.config.autoSync) {
        return;
      }
      const minutes = Math.max(1, Number(this.config.intervalMinutes) || 10);
      this._intervalTimer = setInterval(() => {
        if (!this._syncPromise && this.config.primary) {
          this.syncNow({ manual: false }).catch(e => this._handleBackgroundError(e));
        }
      }, minutes * 60 * 1000);
    }

    _scheduleDebouncedSync() {
      if (!this.config || !this.config.autoSync || !this.config.primary) {
        return;
      }
      let seconds = 5;
      try {
        seconds = Number(Zotero.Prefs.get("multisync.debounceSeconds")) || 5;
      }
      catch (e) {}
      const delay = Math.max(1, seconds) * 1000;
      if (this._debounceTimer) {
        clearTimeout(this._debounceTimer);
      }
      this._debounceTimer = setTimeout(() => {
        this._debounceTimer = null;
        if (!this._syncPromise && this.config.primary) {
          this.syncNow({ manual: false }).catch(e => this._handleBackgroundError(e));
        }
      }, delay);
    }

    _releaseApplyingSoon() {
      if (this._releaseTimer) {
        clearTimeout(this._releaseTimer);
      }
      this._releaseTimer = setTimeout(() => {
        this._applying = false;
        this._releaseTimer = null;
      }, 500);
    }

    notify(event, type, ids, extraData) {
      if (!this.config || !this.config.autoSync || !this.config.primary) {
        return;
      }
      if (this._applying) {
        return;
      }
      if (!["add", "modify", "delete", "trash", "restore", "index"].includes(event)) {
        return;
      }
      if (extraData) {
        if (extraData.skipAutoSync) {
          return;
        }
        for (const key of Object.keys(extraData)) {
          const value = extraData[key];
          if (value && value.skipAutoSync) {
            return;
          }
        }
      }
      this._scheduleDebouncedSync();
    }

    _prefixFor(source) {
      if (source && source.prefix) return source.prefix;
      if (source && source.type === "360") return "zotero";
      return (this.config && this.config.prefix) || "zotero-multisync";
    }

    createStore(source) {
      if (!source || !source.type) {
        throw new Util.ZmsError("同步源配置缺少类型", "ERR_BAD_CONFIG");
      }
      if (source.type === "webdav" || source.type === "cstcloud") {
        const cfg = source.type === "cstcloud"
          ? Object.assign({}, source, {
              name: source.name || "中国科技云数据胶囊",
              url: source.url || "https://data.cstcloud.cn/dav"
            })
          : source;
        return new WebDav.WebDavStore(cfg);
      }
      if (source.type === "s3") {
        return new S3.S3Store(source);
      }
      if (source.type === "360") {
        const cfg = Object.assign({}, source, {
          type: "webdav",
          name: source.name || "360AI云盘",
          url: source.url || Cloud360.DEFAULT_WEBDAV_URL
        });
        return new WebDav.WebDavStore(cfg);
      }
      throw new Util.ZmsError(`不支持的同步源类型：${source.type}`, "ERR_BAD_CONFIG");
    }

    _getUserAgent() {
      try {
        const version = Zotero.version || "8.0";
        if (Zotero.VersionHeader && typeof Zotero.VersionHeader.getPlainFirefoxUA === "function") {
          const plain = Zotero.VersionHeader.getPlainFirefoxUA();
          const withoutFirefox = String(plain)
            .replace(/\s*Firefox\/[^\s]+/g, " ")
            .replace(/\s+/g, " ")
            .trim();
          return `${withoutFirefox} Zotero/${version}`;
        }
        return `Zotero/${version}`;
      }
      catch (e) {
        return "Zotero/8.0";
      }
    }

    _buildRepo(source, fallbackName) {
      const storeConfig = Object.assign({ userAgent: this._getUserAgent() }, source);
      const store = this.createStore(storeConfig);
      return new Repo.RemoteRepo({
        store,
        prefix: this._prefixFor(source),
        name: source.name || store.name || fallbackName
      });
    }

    async testSource(source) {
      const repo = this._buildRepo(source, "同步源");
      await repo.test();
      return true;
    }

    async _loadExternal360Session() {
      const keys = [
        "extensions.zotero-yunpan-sync.oauth-session",
        "yunpan-sync.oauth-session"
      ];
      for (const key of keys) {
        let raw = null;
        try {
          raw = Zotero.Prefs.get(key);
        }
        catch (e) {}
        if (!raw) {
          try {
            raw = Services.prefs.getStringPref("extensions.zotero." + key);
          }
          catch (e) {}
        }
        if (typeof raw === "string" && raw) {
          try {
            const session = JSON.parse(raw);
            if (session && session.access_token && session.qid) {
              return session;
            }
          }
          catch (e) {}
        }
      }
      return null;
    }

    _readZoteroWebdavConfig() {
      let url = "";
      let username = "";
      let protocol = "";
      try {
        url = String(Zotero.Prefs.get("sync.storage.url") || "");
        username = String(Zotero.Prefs.get("sync.storage.username") || "");
        protocol = String(Zotero.Prefs.get("sync.storage.protocol") || "");
      }
      catch (e) {}
      return { url, username, protocol };
    }

    _is360WebdavUrl(url) {
      try {
        const host = new URL(url).hostname.toLowerCase();
        return host === "eyun.360.cn" || host.endsWith(".eyun.360.cn")
          || host === "yunpan.com" || host.endsWith(".yunpan.com")
          || host === "yunpan.cn" || host.endsWith(".yunpan.cn");
      }
      catch (e) {
        return false;
      }
    }

    async _readZoteroWebdavPassword(username) {
      if (!username) return "";
      // Only reuse a password that is explicitly configured for this same 360 account
      // in Zotero's own WebDAV settings. Never try unrelated credentials.
      const cfg = this._readZoteroWebdavConfig();
      if (!cfg.url || !cfg.username || cfg.username !== username) {
        return "";
      }
      if (cfg.protocol && cfg.protocol !== "webdav") {
        return "";
      }
      if (!this._is360WebdavUrl(cfg.url)) {
        return "";
      }
      try {
        const mode = Zotero.Sync && Zotero.Sync.Storage && Zotero.Sync.Storage.Mode
          ? Zotero.Sync.Storage.Mode.WebDAV
          : null;
        let controller = mode;
        if (typeof controller === "function") {
          controller = new mode({});
        }
        if (controller && typeof controller.getPassword === "function") {
          const pwd = await controller.getPassword();
          if (pwd) {
            this.addLog("已从 Zotero 同步设置读取到当前 360AI云盘账号的 WebDAV 密码");
            return pwd;
          }
        }
      }
      catch (e) {
        this.addLog("调用 Zotero WebDAV 密码读取失败：" + (e.message || e));
      }
      try {
        if (!Services.logins || typeof Services.logins.searchLoginsAsync !== "function") {
          return "";
        }
        const queries = [
          { origin: "chrome://zotero", httpRealm: "Zotero Storage Server (encrypted)" },
          { origin: "chrome://zotero", httpRealm: "Zotero Storage Server" }
        ];
        const seen = new Set();
        for (const query of queries) {
          let found = [];
          try {
            found = await Services.logins.searchLoginsAsync(query);
          }
          catch (e) {
            continue;
          }
          for (const login of found || []) {
            if (!login || !login.password) continue;
            if (String(login.username || "") !== username) continue;
            const realm = String(login.httpRealm || "");
            if (!realm.startsWith("Zotero Storage Server")) continue;
            const id = login.guid || `${login.username}:${realm}`;
            if (seen.has(id)) continue;
            seen.add(id);
            let password = login.password;
            try {
              if (Zotero.OSKeyStore && typeof Zotero.OSKeyStore.isEncrypted === "function"
                  && Zotero.OSKeyStore.isEncrypted(password)) {
                password = await Zotero.OSKeyStore.decrypt(password);
              }
            }
            catch (e) {
              this.addLog("解密 Zotero 保存的 WebDAV 密码失败：" + (e.message || e));
              continue;
            }
            if (password) {
              this.addLog("已从 Zotero 登录管理器读取到当前 360AI云盘账号的 WebDAV 密码");
              return password;
            }
          }
        }
      }
      catch (e) {
        this.addLog("读取 Zotero 密码管理器失败：" + (e.message || e));
      }
      this.addLog(`未找到与 360AI云盘账号「${username}」对应的已保存 WebDAV 密码，请填写 360 云盘密码`);
      return "";
    }

    async _autoFill360Passwords() {
      const sources = [];
      if (this.config && this.config.primary) sources.push(this.config.primary);
      for (const backup of (this.config && this.config.backups) || []) {
        if (backup) sources.push(backup);
      }
      let changed = false;
      for (const source of sources) {
        if (!source || source.type !== "360") continue;
        if (source.password || !source.username) continue;
        try {
          const password = await this._readZoteroWebdavPassword(source.username);
          if (password) {
            source.password = password;
            changed = true;
            this.addLog(`已为 360AI云盘源「${source.name || "360AI云盘"}」填入同一账号在 Zotero 中保存的 WebDAV 密码`);
          }
        }
        catch (e) {}
      }
      return changed;
    }

    _statusFrom360Session(session, external = false) {
      if (!session) return { loggedIn: false, externalSession: external };
      const profile = session.profile || null;
      return {
        loggedIn: !external,
        externalSession: external,
        qid: String(session.qid || ""),
        userName: session.username || (profile && profile.userName) || "",
        nickName: (profile && profile.nickName) || "",
        mobile: session.mobile || (profile && profile.mobile) || "",
        webdavUrl: session.webdav_url || "",
        maxFileBytes: Number(session.max_file_bytes) || 0
      };
    }

    async _refresh360StatusCache() {
      const own = await this._readJson(this._session360Path(), null);
      if (own && own.access_token && own.qid) {
        this.cloud360Status = this._statusFrom360Session(own, false);
        return this.cloud360Status;
      }
      const external = await this._loadExternal360Session();
      if (external) {
        this.cloud360Status = this._statusFrom360Session(external, true);
        return this.cloud360Status;
      }
      this.cloud360Status = { loggedIn: false, externalSession: false };
      return this.cloud360Status;
    }

    _getCloud360() {
      if (!this.cloud360) {
        this.cloud360 = new Cloud360.Cloud360Auth({
          http: Http,
          loadSession: async () => {
            const own = await this._readJson(this._session360Path(), null);
            if (own && own.access_token && own.qid) return own;
            return await this._loadExternal360Session();
          },
          saveSession: async (session) => {
            await this._writeJson(this._session360Path(), session);
            this.cloud360Status = this._statusFrom360Session(session, false);
          },
          log: msg => this.addLog(msg)
        });
      }
      return this.cloud360;
    }

    async login360() {
      const auth = this._getCloud360();
      this.addLog("开始 360AI云盘 OAuth 登录");
      const identity = await auth.authorize();
      const password = await this._readZoteroWebdavPassword(identity.username);
      await this._refresh360StatusCache();
      this.addLog(`360AI云盘登录成功：${identity.accountName || identity.username || identity.mobile || ""}`);
      return {
        webdavUrl: identity.webdavUrl,
        username: identity.username,
        mobile: identity.mobile,
        maxFileBytes: identity.maxFileBytes,
        accountName: identity.accountName,
        profile: identity.profile,
        password
      };
    }

    async import360Config() {
      const auth = this._getCloud360();
      let identity = null;
      let lastError = null;
      let session = await this._readJson(this._session360Path(), null);
      if (!session || !session.access_token || !session.qid) {
        session = await this._loadExternal360Session();
      }
      if (session) {
        try {
          identity = await auth.refreshIdentityWithSession(session);
        }
        catch (e) {
          lastError = e;
          try {
            const cached = await this._readJson(this._session360Path(), null);
            if (cached && cached.webdav_url) {
              identity = auth._identityFromSession(cached);
            }
          }
          catch (e2) {}
        }
      }
      const zoteroCfg = this._readZoteroWebdavConfig();
      let webdavUrl = identity && identity.webdavUrl ? identity.webdavUrl : "";
      let username = identity && identity.username ? identity.username : "";
      let mobile = identity && identity.mobile ? identity.mobile : "";
      let maxFileBytes = identity && identity.maxFileBytes ? identity.maxFileBytes : 0;
      let accountName = identity && identity.accountName ? identity.accountName : "";
      let profile = identity && identity.profile ? identity.profile : null;
      const is360Url = zoteroCfg.url && /eyun\.360\.cn/i.test(zoteroCfg.url);
      if (!webdavUrl && is360Url) {
        webdavUrl = zoteroCfg.url;
      }
      if (!username && zoteroCfg.username) {
        username = zoteroCfg.username;
      }
      if (!webdavUrl) {
        if (lastError) throw lastError;
        throw new Error("未找到可导入的 360AI云盘登录状态或 Zotero WebDAV 配置");
      }
      if (!maxFileBytes) {
        maxFileBytes = Cloud360.DEFAULT_MAX_UPLOAD_BYTES;
      }
      const password = await this._readZoteroWebdavPassword(username);
      await this._refresh360StatusCache();
      this.addLog(`已导入 360AI云盘配置${username ? "：" + username : ""}`);
      return {
        webdavUrl,
        username,
        mobile,
        maxFileBytes,
        accountName: accountName || username,
        profile,
        password
      };
    }

    isZoteroSyncActive() {
      try {
        if (Zotero.Sync && Zotero.Sync.Runner && Zotero.Sync.Runner.enabled) {
          return true;
        }
        if (Zotero.Sync && Zotero.Sync.Data && Zotero.Sync.Data.Local) {
          return !!Zotero.Sync.Data.Local.hasCachedCredentials;
        }
      }
      catch (e) {}
      return false;
    }

    addLog(message) {
      const text = String(message || "");
      if (!text) return;
      const time = new Date().toTimeString().slice(0, 8);
      this._logs.push(`[${time}] ${text}`);
      if (this._logs.length > MAX_LOGS) {
        this._logs.splice(0, this._logs.length - MAX_LOGS);
      }
      try {
        Zotero.debug(`[Zotero MultiSync] ${text}`);
      }
      catch (e) {}
    }

    _formatSummary(result) {
      if (!result || !result.primary) return "";
      const p = result.primary;
      const parts = [];
      parts.push(p.changed ? `主源已更新到第 ${p.generation} 版` : "主源无变更");
      if (p.appliedLocal) parts.push(`应用主源变更 ${p.appliedLocal} 项`);
      if (p.downloadedFiles && p.downloadedFiles.length) {
        parts.push(`下载附件 ${p.downloadedFiles.length} 个`);
      }
      if (p.uploadedFiles && p.uploadedFiles.length) {
        parts.push(`上传附件 ${p.uploadedFiles.length} 个`);
      }
      if (p.conflicts && p.conflicts.length) {
        parts.push(`处理冲突 ${p.conflicts.length} 个`);
      }
      for (const b of result.backups || []) {
        if (b.error) {
          parts.push(`备源「${b.name}」失败：${b.error}`);
        }
        else if (b.skipped) {
          parts.push(`备源「${b.name}」已是最新`);
        }
        else {
          parts.push(`备源「${b.name}」已推送（上传附件 ${b.uploadedFiles}，清理 ${b.deletedFiles}）`);
        }
      }
      return parts.join("；");
    }

    _onProgress(event) {
      const labels = {
        "read-primary": "读取主源清单",
        "snapshot-local": "扫描本地文库",
        "reconcile": "比对与合并",
        "apply-local": "写入本地文库",
        "upload-file": "上传附件",
        "download-file": "下载附件",
        "write-manifest": "提交主源清单",
        "backup-upload-file": "推送备源附件",
        "backup-write-manifest": "提交备源清单"
      };
      this.currentPhase = labels[event.phase] || event.phase || "";
      this._updateSyncButtons();
    }

    async _resolveConflict(info) {
      if (this._conflictDefault) {
        return this._conflictDefault;
      }
      const prompt = Services.prompt;
      const win = Zotero.getMainWindow ? Zotero.getMainWindow() : null;
      const text = this._describeConflict(info);
      const flags = prompt.BUTTON_POS_0 * prompt.BUTTON_TITLE_IS_STRING
        + prompt.BUTTON_POS_1 * prompt.BUTTON_TITLE_IS_STRING
        + prompt.BUTTON_POS_2 * prompt.BUTTON_TITLE_CANCEL;
      const checkState = { value: false };
      const button = prompt.confirmEx(
        win,
        "多源同步冲突",
        text,
        flags,
        "使用本机版本",
        "使用主源版本",
        null,
        "对本次同步剩余冲突使用相同选择",
        checkState
      );
      if (button !== 0 && button !== 1) {
        throw new Util.AbortSyncError("已取消同步");
      }
      const choice = button === 0 ? "local" : "remote";
      if (checkState.value) {
        this._conflictDefault = choice;
      }
      this.addLog(`冲突 ${info.kind} ${info.key}：选择${choice === "local" ? "本机" : "主源"}版本`);
      return choice;
    }

    _describeConflict(info) {
      const kindNames = {
        item: "条目",
        collection: "分类",
        search: "保存搜索",
        setting: "设置",
        attachment: "附件文件"
      };
      const kind = info.type === "file" ? "附件文件" : (kindNames[info.kind] || info.kind);
      let name = info.key;
      if (info.type === "file") {
        name = (info.itemData && info.itemData.filename) || info.key;
      }
      else if (info.kind === "item") {
        const data = info.localData || info.remoteData || {};
        name = data.title || stripHtml(data.note) || data.filename || info.key;
      }
      else if (info.kind === "collection" || info.kind === "search") {
        const data = info.localData || info.remoteData || {};
        name = data.name || info.key;
      }
      const lines = [
        `类型：${kind}`,
        `对象：${name}（${info.key}）`,
        ""
      ];
      if (info.type === "file") {
        lines.push(`本机文件：${formatFileInfo(info.localFile)}`);
        lines.push(`主源文件：${formatFileInfo(info.remoteFile)}`);
      }
      else {
        lines.push(`本机：${describeState(info.local, info.localData)}`);
        lines.push(`主源：${describeState(info.remote, info.remoteData)}`);
      }
      lines.push("", "两边都修改了同一对象，请选择保留哪个版本。");
      return lines.join("\n");
    }

    async syncNow(options = {}) {
      if (this._syncPromise) {
        return this._syncPromise;
      }
      if (!this.config.primary) {
        const err = new Util.ZmsError("尚未配置主源", "ERR_NO_PRIMARY");
        this.lastError = err;
        this._updateSyncButtons();
        throw err;
      }

      const run = (async () => {
        this._conflictDefault = null;
        this.lastError = null;
        this.currentPhase = "";
        try {
          const primaryRepo = this._buildRepo(this.config.primary, "主源");
          const backupRepos = (this.config.backups || [])
            .filter(Boolean)
            .map((source, index) => this._buildRepo(source, `备源 ${index + 1}`));

          const adapter = new ZoteroLibrary.ZoteroLibrary({
            libraryID: Zotero.Libraries.userLibraryID,
            md5Cache: this.state.md5Cache || {},
            log: msg => this.addLog(msg)
          });

          const origApply = adapter.applyChanges.bind(adapter);
          adapter.applyChanges = async (ops) => {
            this._applying = true;
            try {
              return await origApply(ops);
            }
            finally {
              this._releaseApplyingSoon();
            }
          };
          const origWrite = adapter.writeFile.bind(adapter);
          adapter.writeFile = async (key, info, bytes) => {
            this._applying = true;
            try {
              return await origWrite(key, info, bytes);
            }
            finally {
              this._releaseApplyingSoon();
            }
          };

          this.currentPhase = "同步中";
          const result = await Repo.syncAll({
            local: adapter,
            primaryRepo,
            backupRepos,
            state: this.state,
            deviceId: this.config.deviceId,
            conflictResolver: info => this._resolveConflict(info),
            log: msg => this.addLog(msg),
            onProgress: event => this._onProgress(event)
          });

          this.state.base = result.base;
          this.lastSync = Util.nowIso();
          this.lastSummary = this._formatSummary(result);
          this.lastError = null;
          this.currentPhase = "";
          await this.saveState();
          this.addLog(this.lastSummary);
          this._updateSyncButtons();

          if (options.manual) {
            this._notifyUser("多源同步完成", this.lastSummary);
          }
          return result;
        }
        catch (e) {
          this.lastError = e;
          this.currentPhase = "";
          this.addLog(`同步失败：${e.message || e}`);
          try {
            await this.saveState();
          }
          catch (e2) {}
          this._updateSyncButtons();
          throw e;
        }
      })();

      this._syncPromise = run;
      this._updateSyncButtons();
      try {
        return await run;
      }
      finally {
        if (this._syncPromise === run) {
          this._syncPromise = null;
        }
        this._conflictDefault = null;
        this._updateSyncButtons();
      }
    }

    _handleBackgroundError(error) {
      if (error instanceof Util.AbortSyncError) {
        return;
      }
      this.addLog(`后台同步失败：${error.message || error}`);
    }

    _alertError(error) {
      if (error instanceof Util.AbortSyncError) {
        return;
      }
      this.addLog(`同步错误：${error.message || error}`);
      try {
        const win = Zotero.getMainWindow ? Zotero.getMainWindow() : null;
        Services.prompt.alert(win, "多源同步", error.message || String(error));
      }
      catch (e) {}
    }

    _notifyUser(title, text) {
      try {
        const pw = new Zotero.ProgressWindow({ closeOnClick: true });
        pw.changeHeadline(title);
        pw.addDescription(text);
        pw.show();
        if (pw.startCloseTimer) {
          pw.startCloseTimer(5000);
        }
      }
      catch (e) {
        try {
          Zotero.debug(`[Zotero MultiSync] ${title}: ${text}`);
        }
        catch (e2) {}
      }
    }

    getStatus() {
      return {
        syncing: !!this._syncPromise,
        phase: this.currentPhase,
        lastSync: this.lastSync,
        lastSyncLocal: Util.formatLocalTimestamp(this.lastSync),
        lastError: this.lastError ? (this.lastError.message || String(this.lastError)) : null,
        lastSummary: this.lastSummary,
        logs: this._logs.slice(),
        zoteroSyncActive: this.isZoteroSyncActive(),
        cloud360: Object.assign({}, this.cloud360Status || {}),
        config: this.config ? JSON.parse(JSON.stringify(this.config)) : null
      };
    }
  }

  const service = new MultiSyncService();
  Zotero.ZoteroMultiSync = service;
  return { MultiSyncService, service };
});
