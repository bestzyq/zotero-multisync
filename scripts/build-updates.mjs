import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const repo = "bestzyq/zotero-multisync";
const manifest = JSON.parse(readFileSync(join(root, "addon/manifest.json"), "utf8"));
const zoteroManifest = manifest.applications.zotero;
const version = manifest.version;
const xpiPath = join(root, "dist", `zotero-multisync-${version}.xpi`);

if (!existsSync(xpiPath)) {
  throw new Error(`Missing ${xpiPath}; run npm run build first`);
}

const hash = createHash("sha256").update(readFileSync(xpiPath)).digest("hex");
const updatesPath = join(root, "updates.json");
const data = existsSync(updatesPath)
  ? JSON.parse(readFileSync(updatesPath, "utf8"))
  : { addons: {} };

const addon = data.addons[zoteroManifest.id] || { updates: [] };
const entry = {
  version,
  update_link: `https://cnb.cool/${repo}/-/releases/download/v${version}/zotero-multisync-${version}.xpi`,
  update_hash: `sha256:${hash}`,
  applications: {
    zotero: {
      strict_min_version: zoteroManifest.strict_min_version,
      strict_max_version: zoteroManifest.strict_max_version
    }
  }
};

const byVersion = new Map((addon.updates || []).map(item => [item.version, item]));
byVersion.set(version, entry);
const compareVersions = (a, b) => {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
};
addon.updates = [...byVersion.values()].sort((a, b) => compareVersions(a.version, b.version));
data.addons[zoteroManifest.id] = addon;

writeFileSync(updatesPath, JSON.stringify(data, null, 2) + "\n");
console.log(`Updated ${updatesPath} for ${version} (sha256:${hash})`);
