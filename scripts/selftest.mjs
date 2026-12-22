#!/usr/bin/env node
// Headless integration self-test for the settings pane.
//
// Creates an isolated Zotero profile (its own dataDir, no library/session touch),
// installs dist/zotero-multisync-<version>.xpi, enables the plugin's self-test
// pref, launches Zotero with -headless, and waits for the pane to mount.
//
//   node scripts/selftest.mjs
//   ZOTERO_EXE="D:/Program Files/Zotero/zotero.exe" node scripts/selftest.mjs
//
// Exits 0 when diag.log contains "pane mounted" and at least one rendered field.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(root, "addon", "manifest.json"), "utf8"));
const addonID = manifest.applications.zotero.id;
const version = manifest.version;
const xpi = join(root, "dist", `zotero-multisync-${version}.xpi`);
const zoteroExe = process.env.ZOTERO_EXE || "D:/Program Files/Zotero/zotero.exe";

if (!existsSync(xpi)) {
  console.error(`Missing ${xpi}; run "npm run build" first.`);
  process.exit(2);
}
if (!existsSync(zoteroExe)) {
  console.error(`Zotero executable not found: ${zoteroExe} (set ZOTERO_EXE)`);
  process.exit(2);
}

const base = join(tmpdir(), `zms-selftest-${Date.now()}`);
const profile = join(base, "profile");
const data = join(base, "data");
mkdirSync(join(profile, "extensions"), { recursive: true });
mkdirSync(data, { recursive: true });
copyFileSync(xpi, join(profile, "extensions", `${addonID}.xpi`));

const escape = value => value.replace(/\\/g, "\\\\");
writeFileSync(join(profile, "prefs.js"), [
  `user_pref("extensions.zotero.dataDir", "${escape(data)}");`,
  `user_pref("extensions.zotero.useDataDir", true);`,
  `user_pref("extensions.zotero.firstRun2", false);`,
  `user_pref("extensions.zotero.sync.autoSync", false);`,
  `user_pref("extensions.zotero.sync.storage.enabled", false);`,
  `user_pref("extensions.zotero.httpServer.enabled", false);`,
  `user_pref("extensions.zotero.pluginAutoUpdate", false);`,
  `user_pref("extensions.zotero.multisync.selfTest", true);`,
  `user_pref("extensions.autoDisableScopes", 0);`,
  `user_pref("extensions.enabledScopes", 15);`,
  `user_pref("xpinstall.signatures.required", false);`,
  ""
].join("\n"), "utf8");

const diagPath = join(data, "zotero-multisync", "diag.log");
const startupError = join(data, "zotero-multisync", "startup-error.log");
const child = spawn(zoteroExe, [
  "-no-remote", "-new-instance", "-headless", "-profile", profile
], { detached: false, stdio: "ignore" });

function stop() {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    }
    else {
      child.kill("SIGKILL");
    }
  }
  catch {}
}

let passed = false;
try {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline) {
    await delay(1000);
    if (existsSync(startupError)) {
      console.error("FAIL: plugin startup threw:\n" + readFileSync(startupError, "utf8"));
      break;
    }
    if (existsSync(diagPath)) {
      const text = readFileSync(diagPath, "utf8");
      const mounted = text.match(/pane mounted: primaryEls=(\d+)/);
      const progress = text.match(/progress windows=(\d+)/);
      if (mounted && progress) {
        const fields = Number(mounted[1]);
        const progressWindows = Number(progress[1]);
        const hasPrefs = /hasPrefsWindow=true/.test(text);
        console.log(text.trim());
        if (fields > 0 && progressWindows === 0 && hasPrefs) {
          passed = true;
        }
        else {
          console.error(
            `FAIL: fields=${fields}, progressWindows=${progressWindows}, hasPrefsWindow=${hasPrefs}`
          );
        }
        break;
      }
    }
  }
  if (!passed) {
    const hint = existsSync(diagPath) ? readFileSync(diagPath, "utf8").trim() : "(no diag.log)";
    console.error("FAIL: self-test assertions not satisfied\n" + hint);
  }
}
finally {
  stop();
  // Give Zotero a moment to release the data directory before cleanup.
  await delay(2500);
  if (passed) {
    try {
      rmSync(base, { recursive: true, force: true });
    }
    catch (e) {
      console.error(`Note: could not remove ${base} (${e.code || e.message})`);
    }
  }
  else {
    console.error(`Kept test profile for inspection: ${base}`);
  }
}

console.log(passed ? "OK: settings pane mounted" : "FAILED");
process.exit(passed ? 0 : 1);
