(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./lib/util.js"));
  }
  else {
    root.ZMS = root.ZMS || {};
    root.ZMS.PrefsUI = factory(root.ZMS.Util);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util) {
  "use strict";

  // This file is loaded into the plugin's own scope (see bootstrap.js), the same
  // scope as service.js — the pattern used by zotero-format-metadata, zotero-llm
  // and other Zotero 7/10 plugins. The pane markup calls
  // Zotero.ZoteroMultiSync.onPrefsLoad(window) from an inline attribute, so the
  // handler runs in the chrome window's compartment and reaches the service
  // directly. There is no sandbox script, no global-pointer guessing and no
  // polling: either the plugin is loaded or the pane stays empty with a reason.

  const XHTML_NS = "http://www.w3.org/1999/xhtml";
  const CSTCLOUD_WEBDAV_URL = "https://data.cstcloud.cn/dav";
  const DEFAULT_360_WEBDAV_URL = "https://openapi.eyun.360.cn/dav";
  const SOURCE_TYPE_OPTIONS = [
    ["cstcloud", "中国科技云数据胶囊"],
    ["360", "360AI云盘"],
    ["webdav", "WebDAV（自定义）"],
    ["s3", "S3 兼容对象存储（自定义）"]
  ];
  const SOURCE_TYPE_LABELS = Object.fromEntries(SOURCE_TYPE_OPTIONS);

  let win = null;
  let doc = null;
  let service = null;
  let els = {};
  let currentConfig = null;
  let primarySource = null;
  let backups = [];
  let statusTimer = null;
  let busy = false;
  let lastLogText = "";
  let transient = null;
  let transientTimer = null;

  function sourceTypeLabel(type) {
    return SOURCE_TYPE_LABELS[type] || "WebDAV（自定义）";
  }

  function h(tag, attrs, ...children) {
    const el = doc.createElementNS(XHTML_NS, tag);
    if (attrs) {
      for (const [name, value] of Object.entries(attrs)) {
        if (value === undefined || value === null) continue;
        if (name === "class") el.className = value;
        else if (name === "text") el.textContent = value;
        else el.setAttribute(name, String(value));
      }
    }
    for (const child of children) {
      if (child === undefined || child === null) continue;
      if (typeof child === "string") el.appendChild(doc.createTextNode(child));
      else el.appendChild(child);
    }
    return el;
  }

  function normalizeSource(source, defaultType, defaultName) {
    const allowed = ["cstcloud", "360", "s3", "webdav"];
    const type = source && allowed.includes(source.type) ? source.type : defaultType;
    if (type === "360") {
      return {
        type: "360",
        name: (source && source.name) || defaultName,
        prefix: (source && source.prefix) || "",
        url: (source && source.url) || DEFAULT_360_WEBDAV_URL,
        username: (source && source.username) || "",
        password: (source && source.password) || "",
        maxFileBytes: Number(source && source.maxFileBytes) || 0
      };
    }
    if (type === "s3") {
      return {
        type: "s3",
        name: (source && source.name) || defaultName,
        prefix: (source && source.prefix) || "",
        endpoint: (source && source.endpoint) || "",
        region: (source && source.region) || "us-east-1",
        bucket: (source && source.bucket) || "",
        accessKeyId: (source && source.accessKeyId) || "",
        secretAccessKey: (source && source.secretAccessKey) || "",
        sessionToken: (source && source.sessionToken) || "",
        forcePathStyle: !source || source.forcePathStyle !== false
      };
    }
    if (type === "cstcloud") {
      return {
        type: "cstcloud",
        name: (source && source.name) || defaultName,
        prefix: (source && source.prefix) || "",
        url: (source && source.url) || CSTCLOUD_WEBDAV_URL,
        username: (source && source.username) || "",
        password: (source && source.password) || ""
      };
    }
    return {
      type: "webdav",
      name: (source && source.name) || defaultName,
      prefix: (source && source.prefix) || "",
      url: (source && source.url) || "",
      username: (source && source.username) || "",
      password: (source && source.password) || ""
    };
  }

  function cleanSource(source) {
    if (!source) return null;
    if (source.type === "360") {
      return {
        type: "360",
        name: source.name || "360AI云盘",
        prefix: source.prefix || "",
        url: source.url || DEFAULT_360_WEBDAV_URL,
        username: source.username || "",
        password: source.password || "",
        maxFileBytes: Number(source.maxFileBytes) || 0
      };
    }
    if (source.type === "s3") {
      return {
        type: "s3",
        name: source.name || "S3",
        prefix: source.prefix || "",
        endpoint: source.endpoint || "",
        region: source.region || "us-east-1",
        bucket: source.bucket || "",
        accessKeyId: source.accessKeyId || "",
        secretAccessKey: source.secretAccessKey || "",
        sessionToken: source.sessionToken || "",
        forcePathStyle: !!source.forcePathStyle
      };
    }
    if (source.type === "cstcloud") {
      return {
        type: "cstcloud",
        name: source.name || "中国科技云数据胶囊",
        prefix: source.prefix || "",
        url: source.url || CSTCLOUD_WEBDAV_URL,
        username: source.username || "",
        password: source.password || ""
      };
    }
    return {
      type: "webdav",
      name: source.name || "WebDAV",
      prefix: source.prefix || "",
      url: source.url || "",
      username: source.username || "",
      password: source.password || ""
    };
  }

  function makeTextInput(value, onChange, type = "text", placeholder = "") {
    const input = h("input", { type, placeholder });
    input.value = value || "";
    input.addEventListener("input", () => onChange(input.value));
    return input;
  }

  function field(labelText, inputEl) {
    return h("label", { class: "zms-field" }, h("span", null, labelText), inputEl);
  }

  function grid(...children) {
    return h("div", { class: "zms-grid" }, ...children);
  }

  function serviceStatus() {
    if (!service) {
      throw new Error("插件服务尚未加载");
    }
    return service.getStatus();
  }

  function renderSource(container, source, options = {}) {
    const card = h("div", { class: "zms-source" });

    const header = h("div", { class: "zms-source-header" });
    header.appendChild(h("span", null, sourceTypeLabel(source.type)));
    if (options.removable) {
      const removeBtn = h("button", {
        type: "button",
        class: "zms-btn zms-source-remove",
        text: "移除"
      });
      removeBtn.addEventListener("click", () => options.onRemove && options.onRemove());
      header.appendChild(removeBtn);
    }
    card.appendChild(header);

    const typeSelect = h("select");
    for (const [value, label] of SOURCE_TYPE_OPTIONS) {
      const opt = h("option", { value }, label);
      if (value === source.type) opt.selected = true;
      typeSelect.appendChild(opt);
    }
    typeSelect.addEventListener("change", () => {
      const nextType = typeSelect.value;
      if (nextType === source.type) return;
      const switched = normalizeSource(null, nextType, source.name || (options.removable ? "备源" : "主源"));
      switched.name = source.name || switched.name;
      switched.prefix = source.prefix || "";
      Object.keys(source).forEach(key => delete source[key]);
      Object.assign(source, switched);
      source.type = nextType;
      if (options.onChange) options.onChange();
    });

    card.appendChild(grid(
      field("源名称", makeTextInput(source.name, v => { source.name = v; })),
      field("同步源类型", typeSelect)
    ));
    const prefixPlaceholder = source.type === "360"
      ? "zotero"
      : ((currentConfig && currentConfig.prefix) || "zotero-multisync");
    card.appendChild(field(
      source.type === "360"
        ? "远端目录前缀（留空则使用 zotero；同一账号多源时请分别设置）"
        : "远端目录前缀（留空则使用全局前缀）",
      makeTextInput(source.prefix, v => { source.prefix = v; }, "text", prefixPlaceholder)
    ));

    if (source.type === "s3") {
      card.appendChild(field(
        "Endpoint（例如 https://s3.amazonaws.com 或 http://127.0.0.1:9000）",
        makeTextInput(source.endpoint, v => { source.endpoint = v; }, "text", "https://...")
      ));
      card.appendChild(grid(
        field("Region", makeTextInput(source.region, v => { source.region = v; }, "text", "us-east-1")),
        field("Bucket", makeTextInput(source.bucket, v => { source.bucket = v; }))
      ));
      card.appendChild(grid(
        field("Access Key ID", makeTextInput(source.accessKeyId, v => { source.accessKeyId = v; })),
        field("Secret Access Key", makeTextInput(source.secretAccessKey, v => { source.secretAccessKey = v; }, "password"))
      ));
      card.appendChild(field(
        "Session Token（可选）",
        makeTextInput(source.sessionToken, v => { source.sessionToken = v; }, "password")
      ));
      const styleCheckbox = h("input", { type: "checkbox" });
      styleCheckbox.checked = !!source.forcePathStyle;
      styleCheckbox.addEventListener("change", () => { source.forcePathStyle = styleCheckbox.checked; });
      card.appendChild(h("label", { class: "zms-check" }, styleCheckbox, " 使用 Path-Style 访问（MinIO 等多数自建服务建议开启）"));
    }
    else if (source.type === "360") {
      let status360 = {};
      try {
        status360 = serviceStatus().cloud360 || {};
      }
      catch (e) {
        status360 = {};
      }
      let statusText = "360AI云盘：未登录";
      if (status360.loggedIn) {
        const who = [status360.userName, status360.mobile].filter(Boolean).join(" / ") || status360.qid || "";
        statusText = "360AI云盘已登录" + (who ? "：" + who : "");
      }
      else if (status360.externalSession) {
        statusText = "检测到本机 360 插件登录会话，可点击「从本机 360/Zotero 导入」直接带入配置";
      }
      card.appendChild(h("p", { class: "zms-hint", text: statusText }));
      const loginBtn = h("button", { type: "button", class: "zms-btn", text: "登录 360AI云盘" });
      const importBtn = h("button", { type: "button", class: "zms-btn", text: "从本机 360/Zotero 导入" });
      const pwdBtn = h("button", { type: "button", class: "zms-btn", text: "设置 360 云盘密码" });
      loginBtn.addEventListener("click", () => login360ForSource(source, options.onChange));
      importBtn.addEventListener("click", () => import360ForSource(source, options.onChange));
      pwdBtn.addEventListener("click", () => {
        try {
          Zotero.launchURL("https://i.360.cn/profile/chuserpwd");
        }
        catch (e) {}
      });
      card.appendChild(h("div", { class: "zms-actions" }, loginBtn, importBtn, pwdBtn));
      card.appendChild(h("p", {
        class: "zms-hint",
        text: "登录后自动填入 WebDAV 地址和用户名。WebDAV 密码为 360 云盘密码（360 授权接口不返回密码，需要填写一次并会保存在本机，之后不会清空）；若 Zotero 当前 WebDAV 配置就是同一 360 账号，会自动带入其已保存的密码。"
      }));
      if (source.maxFileBytes) {
        const limitMb = Math.round(Number(source.maxFileBytes) / (1024 * 1024) * 100) / 100;
        card.appendChild(h("p", { class: "zms-hint", text: `当前账号单文件上限：${limitMb} MB。` }));
      }
      card.appendChild(h("p", {
        class: "zms-hint",
        text: source.password
          ? "WebDAV 密码：已保存（之后登录/导入/写入不会清空）"
          : "WebDAV 密码：尚未填写。若 Zotero 当前 WebDAV 配置就是同一 360 账号会自动带入；否则请填写 360 云盘密码一次"
      }));
      card.appendChild(field(
        "WebDAV 地址（登录/导入后自动填入）",
        makeTextInput(source.url, v => { source.url = v; }, "text", DEFAULT_360_WEBDAV_URL)
      ));
      card.appendChild(grid(
        field("用户名（登录/导入后自动填入）", makeTextInput(source.username, v => { source.username = v; })),
        field("密码（360 云盘密码）", makeTextInput(source.password, v => { source.password = v; }, "password"))
      ));
    }
    else if (source.type === "cstcloud") {
      card.appendChild(h("p", {
        class: "zms-hint",
        text: "中国科技云数据胶囊使用 WebDAV 接口，地址已预填；如账号提供的是其他胶囊地址可直接修改。"
      }));
      card.appendChild(field(
        "WebDAV URL（数据胶囊）",
        makeTextInput(source.url, v => { source.url = v; }, "text", CSTCLOUD_WEBDAV_URL)
      ));
      card.appendChild(grid(
        field("用户名", makeTextInput(source.username, v => { source.username = v; })),
        field("密码 / 应用密码", makeTextInput(source.password, v => { source.password = v; }, "password"))
      ));
    }
    else {
      card.appendChild(field(
        "WebDAV URL（自定义，例如 https://dav.jianguoyun.com/dav/）",
        makeTextInput(source.url, v => { source.url = v; }, "text", "https://.../dav/")
      ));
      card.appendChild(grid(
        field("用户名", makeTextInput(source.username, v => { source.username = v; })),
        field("密码 / 应用密码", makeTextInput(source.password, v => { source.password = v; }, "password"))
      ));
    }

    container.appendChild(card);
  }

  function apply360Result(source, result) {
    if (!source || !result) return;
    if (result.webdavUrl) source.url = result.webdavUrl;
    if (result.username) source.username = result.username;
    if (result.password) source.password = result.password;
    if (result.maxFileBytes) source.maxFileBytes = Number(result.maxFileBytes) || 0;
  }

  async function login360ForSource(source, onChange) {
    if (busy) return;
    busy = true;
    transient = { text: "请在浏览器中完成 360AI云盘授权，授权完成后会自动返回…", isError: false };
    refreshStatus();
    try {
      const result = await service.login360();
      apply360Result(source, result);
      busy = false;
      const who = [result.accountName || result.username, result.mobile].filter(Boolean).join(" / ");
      showTransient(
        `已登录 360AI云盘${who ? "：" + who : ""}。`
        + (result.password ? "已带入当前 360 账号在 Zotero 中保存的 WebDAV 密码。" : "未找到同一 360 账号已保存的密码，请填写 360 云盘密码。")
      );
    }
    catch (e) {
      busy = false;
      showTransient(`360AI云盘登录失败：${e.message || e}`, true);
    }
    if (onChange) onChange();
  }

  async function import360ForSource(source, onChange) {
    if (busy) return;
    busy = true;
    transient = { text: "正在导入 360AI云盘配置…", isError: false };
    refreshStatus();
    try {
      const result = await service.import360Config();
      apply360Result(source, result);
      busy = false;
      showTransient(
        `已导入 360AI云盘配置${result.username ? "：" + result.username : ""}。`
        + (result.password ? "已带入当前 360 账号在 Zotero 中保存的 WebDAV 密码。" : "未找到同一 360 账号已保存的密码，请填写 360 云盘密码。")
      );
    }
    catch (e) {
      busy = false;
      showTransient(`导入 360AI云盘配置失败：${e.message || e}`, true);
    }
    if (onChange) onChange();
  }

  function renderPrimary() {
    if (!primarySource) {
      primarySource = normalizeSource(null, "cstcloud", "主源");
    }
    els.primary.textContent = "";
    renderSource(els.primary, primarySource, {
      removable: false,
      onChange: renderPrimary
    });
  }

  function renderBackups() {
    els.backups.textContent = "";
    if (!backups.length) {
      els.backups.appendChild(h("p", { class: "zms-hint", text: "尚未添加备源。备源只接收推送，不会把变更读回本机。" }));
      return;
    }
    backups.forEach((source, index) => {
      renderSource(els.backups, source, {
        removable: true,
        onRemove: () => {
          backups.splice(index, 1);
          renderBackups();
        },
        onChange: renderBackups
      });
    });
  }

  function collectConfig() {
    return {
      deviceId: currentConfig && currentConfig.deviceId,
      autoSync: els.autoSync.checked,
      intervalMinutes: Math.max(1, Number(els.interval.value) || 10),
      prefix: els.prefix.value.trim() || "zotero-multisync",
      primary: cleanSource(primarySource),
      backups: backups.map(cleanSource)
    };
  }

  function showTransient(text, isError = false) {
    transient = { text, isError };
    if (transientTimer) {
      clearTimeout(transientTimer);
    }
    transientTimer = setTimeout(() => {
      transient = null;
      transientTimer = null;
      refreshStatus();
    }, 6000);
    refreshStatus();
  }

  function refreshStatus() {
    if (!service || !els.status) return;
    let st;
    try {
      st = service.getStatus();
    }
    catch (e) {
      return;
    }
    if (!st) return;

    if (st.zoteroSyncActive) {
      els.warning.style.display = "block";
      els.warning.textContent = "检测到 Zotero 自带同步仍处于登录/启用状态。建议在「设置 → 同步」中退出 zotero.org 账号并关闭同步，否则文献数据仍会上传到 zotero.org，且两套同步可能互相冲突。";
    }
    else {
      els.warning.style.display = "none";
      els.warning.textContent = "";
    }

    let text;
    let isError = false;
    if (busy && !st.syncing) {
      text = transient ? transient.text : "正在处理…";
      isError = !!(transient && transient.isError);
    }
    else if (st.syncing) {
      text = `同步中…${st.phase ? "（" + st.phase + "）" : ""}`;
    }
    else if (transient) {
      text = transient.text;
      isError = transient.isError;
    }
    else if (st.lastError) {
      text = `上次同步失败：${st.lastError}`;
      isError = true;
    }
    else if (st.lastSummary) {
      const lastSync = st.lastSyncLocal || st.lastSync;
      text = `上次同步${lastSync ? "（" + lastSync + "）" : ""}：${st.lastSummary}`;
    }
    else {
      text = "尚未同步。请先填写主源/备源并保存配置。";
    }
    els.status.textContent = text;
    els.status.classList.toggle("zms-error", isError);

    const logText = st.logs.join("\n");
    if (logText !== lastLogText) {
      lastLogText = logText;
      els.log.textContent = logText;
      els.log.scrollTop = els.log.scrollHeight;
    }

    els.syncNow.disabled = busy || st.syncing;
    els.testAll.disabled = busy || st.syncing;
    els.save.disabled = busy;
  }

  async function onSave() {
    if (busy) return;
    busy = true;
    refreshStatus();
    try {
      const saved = await service.saveConfig(collectConfig());
      currentConfig = saved;
      primarySource = normalizeSource(saved.primary, "webdav", "主源");
      backups = (saved.backups || []).map((b, i) => normalizeSource(b, "webdav", `备源 ${i + 1}`));
      els.autoSync.checked = !!saved.autoSync;
      els.interval.value = saved.intervalMinutes;
      els.prefix.value = saved.prefix;
      renderPrimary();
      renderBackups();
      busy = false;
      showTransient("配置已保存");
    }
    catch (e) {
      busy = false;
      showTransient(`保存失败：${e.message || e}`, true);
    }
  }

  async function onTestAll() {
    if (busy) return;
    busy = true;
    refreshStatus();
    const lines = [];
    let hasError = false;
    try {
      const cfg = collectConfig();
      const targets = [{ label: "主源", source: cfg.primary }];
      cfg.backups.forEach((b, i) => targets.push({ label: `备源 ${i + 1}`, source: b }));
      for (const target of targets) {
        if (!target.source) {
          lines.push(`${target.label}：未配置`);
          hasError = true;
          continue;
        }
        const label = `${target.label}（${target.source.name || target.source.type}）`;
        try {
          await service.testSource(target.source);
          lines.push(`${label}：连接成功`);
        }
        catch (e) {
          lines.push(`${label}：失败 - ${e.message || e}`);
          hasError = true;
        }
      }
    }
    finally {
      busy = false;
    }
    showTransient(lines.join("\n"), hasError);
  }

  async function onSyncNow() {
    if (busy) return;
    busy = true;
    refreshStatus();
    try {
      const saved = await service.saveConfig(collectConfig());
      currentConfig = saved;
      // silent: the pane reports the result itself; Zotero's ProgressWindow is a
      // separate dialog that would take focus away from this settings window.
      await service.syncNow({ manual: true, silent: true });
      busy = false;
      showTransient("同步完成");
    }
    catch (e) {
      busy = false;
      if (e && e.name === "AbortSyncError") {
        showTransient("已取消同步");
      }
      else {
        showTransient(`同步失败：${e.message || e}`, true);
      }
    }
  }

  function bindEvents() {
    els.addBackup.addEventListener("click", () => {
      backups.push(normalizeSource(null, "cstcloud", `备源 ${backups.length + 1}`));
      renderBackups();
    });
    els.save.addEventListener("click", onSave);
    els.testAll.addEventListener("click", onTestAll);
    els.syncNow.addEventListener("click", onSyncNow);
  }

  function showFatal(message) {
    try {
      const status = els.status || doc.getElementById("zms-status");
      if (status) status.textContent = message;
    }
    catch (e) {}
  }

  /**
   * Called from the pane markup's inline onload, i.e. from the chrome window's
   * compartment, with the preferences window as argument.
   */
  function mount(prefsWindow, svc) {
    let step = "prepare";
    try {
      if (!prefsWindow) return false;
      if (prefsWindow === win && els.status) return true;
      unmount();
      win = prefsWindow;
      doc = win.document;
      service = svc || Zotero.ZoteroMultiSync || null;

      step = "find elements";
      els = {
        warning: doc.getElementById("zms-warning"),
        primary: doc.getElementById("zms-primary"),
        backups: doc.getElementById("zms-backups"),
        addBackup: doc.getElementById("zms-add-backup"),
        autoSync: doc.getElementById("zms-auto-sync"),
        interval: doc.getElementById("zms-interval"),
        prefix: doc.getElementById("zms-prefix"),
        save: doc.getElementById("zms-save"),
        testAll: doc.getElementById("zms-test-all"),
        syncNow: doc.getElementById("zms-sync-now"),
        status: doc.getElementById("zms-status"),
        log: doc.getElementById("zms-log")
      };
      if (!els.status) return false;
      if (!els.primary) {
        showFatal("设置面板标记不完整：缺少主源区域，请重新打开「设置」。");
        return false;
      }

      step = "read status";
      if (!service) {
        showFatal("插件服务未启动：请在「工具 → 插件」中确认「Zotero 多源同步」已启用，然后重启 Zotero。");
        return false;
      }
      const status = service.getStatus();
      currentConfig = JSON.parse(JSON.stringify(status.config || service.config || {}));
      primarySource = normalizeSource(currentConfig.primary, "webdav", "主源");
      backups = (currentConfig.backups || []).map((b, i) => normalizeSource(b, "webdav", `备源 ${i + 1}`));
      els.autoSync.checked = !!currentConfig.autoSync;
      els.interval.value = currentConfig.intervalMinutes || 10;
      els.prefix.value = currentConfig.prefix || "zotero-multisync";

      step = "render";
      renderPrimary();
      renderBackups();
      bindEvents();
      refreshStatus();

      statusTimer = setInterval(refreshStatus, 1000);
      win.addEventListener("unload", unmount, { once: true });
      try {
        if (service && typeof service._writeDiag === "function") {
          const fieldCount = els.primary.querySelectorAll("input, select, button").length;
          service._writeDiag(
            `pane mounted: primaryEls=${fieldCount}, status="${String(els.status.textContent || "").slice(0, 80)}"`,
            true
          );
        }
      }
      catch (e) {}
      return true;
    }
    catch (e) {
      const message = (e && e.message) || String(e);
      showFatal(`设置面板初始化失败（${step}）：${message}`);
      try {
        Zotero.logError(e);
      }
      catch (e2) {}
      return false;
    }
  }

  function unmount() {
    if (statusTimer) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
    if (transientTimer) {
      clearTimeout(transientTimer);
      transientTimer = null;
    }
    if (win) {
      try {
        win.removeEventListener("unload", unmount);
      }
      catch (e) {}
    }
    win = null;
    doc = null;
    els = {};
    transient = null;
    lastLogText = "";
    busy = false;
  }

  const api = { mount, unmount };

  // Also hand the API to the service instance directly: scripts loaded into the
  // plugin context do not reliably share a `ZMS` global with each other (the
  // context target and `globalThis` can differ), and a silent undefined lookup
  // here is exactly what made the pane look "completely dead".
  try {
    if (typeof Zotero !== "undefined" && Zotero.ZoteroMultiSync) {
      Zotero.ZoteroMultiSync._prefsUI = api;
    }
  }
  catch (e) {}
  try {
    if (typeof Zotero !== "undefined") {
      Zotero.__zmsPrefsUI = api;
    }
  }
  catch (e) {}

  return api;
});
