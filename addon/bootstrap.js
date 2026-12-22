var pluginContext = null;
var pluginService = null;

function install(data, reason) {}

async function startup({ id, version, rootURI }, reason) {
  try {
    // Plugin updates reuse the same XPI path; flush cached archive/script entries first.
    if (typeof rootURI === "string" && rootURI.startsWith("jar:")) {
      try {
        const xpiFile = Services.io.newURI(rootURI)
          .QueryInterface(Components.interfaces.nsIJARURI)
          .JARFile.QueryInterface(Components.interfaces.nsIFileURL).file;
        Services.obs.notifyObservers(xpiFile, "flush-cache-entry");
      }
      catch (e) {}
    }

    const ctx = {
      rootURI,
      pluginID: id,
      pluginVersion: version,
      Zotero,
      Services,
      IOUtils,
      PathUtils,
      URL,
      TextEncoder,
      TextDecoder,
      crypto,
      fetch: typeof fetch !== "undefined" ? fetch : undefined,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      console: typeof console !== "undefined"
        ? console
        : { log() {}, debug() {}, warn() {}, error() {} }
    };
    ctx._globalThis = ctx;
    ctx.ZMS = {};
    pluginContext = ctx;

    const scripts = [
      "content/lib/util.js",
      "content/lib/http.js",
      "content/lib/cloud360.js",
      "content/lib/merge.js",
      "content/lib/repo.js",
      "content/lib/webdav.js",
      "content/lib/s3.js",
      "content/zotero-adapter.js",
      "content/service.js",
      // Loaded into this same scope: the pane markup calls
      // Zotero.ZoteroMultiSync.onPrefsLoad(window) from an inline attribute, and
      // that resolves ZMS.PrefsUI in the plugin's own compartment.
      "content/preferences.js"
    ];
    for (const script of scripts) {
      Services.scriptloader.loadSubScriptWithOptions(rootURI + script, {
        target: ctx,
        ignoreCache: true
      });
    }
    // Keep a reference to this instance so shutdown() can actually stop it.
    // Without this, disabling or upgrading the plugin leaves the old service
    // (observers, menu, timers and settings pane) running in the background.
    pluginService = Zotero.ZoteroMultiSync || null;
    await Zotero.ZoteroMultiSync.startup({
      pluginID: id,
      version,
      rootURI,
      context: ctx
    });
  }
  catch (e) {
    try {
      Zotero.logError(e);
    }
    catch (e2) {}
    try {
      const dir = PathUtils.join(Zotero.DataDirectory.dir, "zotero-multisync");
      await IOUtils.makeDirectory(dir, { ignoreExisting: true });
      const logPath = PathUtils.join(dir, "startup-error.log");
      const text = `[${new Date().toISOString()}] ${e && (e.stack || e.message) || e}\n`;
      await IOUtils.write(logPath, new TextEncoder().encode(text));
    }
    catch (e3) {}
    throw e;
  }
}

async function onMainWindowLoad({ window }, reason) {
  await (pluginService || Zotero.ZoteroMultiSync)?.onMainWindowLoad(window);
}

async function onMainWindowUnload({ window }, reason) {
  await (pluginService || Zotero.ZoteroMultiSync)?.onMainWindowUnload(window);
}

async function shutdown({ id, version, rootURI }, reason) {
  if (reason === APP_SHUTDOWN) {
    return;
  }
  const service = pluginService;
  pluginService = null;
  try {
    await service?.shutdown();
  }
  catch (e) {
    Zotero.logError(e);
  }
  pluginContext = null;
}

function uninstall(data, reason) {}
