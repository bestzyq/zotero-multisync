import { readFileSync, rmSync, mkdirSync, cpSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const addonDir = join(root, "addon");
const manifest = JSON.parse(readFileSync(join(addonDir, "manifest.json"), "utf8"));
const distDir = join(root, "dist");
const outFile = join(distDir, `zotero-multisync-${manifest.version}.xpi`);

mkdirSync(distDir, { recursive: true });
if (existsSync(outFile)) {
  rmSync(outFile);
}

const files = [
  "manifest.json",
  "bootstrap.js",
  "prefs.js",
  "content",
  "locale"
];
for (const file of files) {
  const src = join(addonDir, file);
  if (!existsSync(src)) {
    throw new Error(`Missing addon file: ${file}`);
  }
}

execFileSync("zip", ["-r", "-X", "-q", outFile, ...files], {
  cwd: addonDir,
  stdio: "inherit"
});

console.log(`Built ${outFile}`);
