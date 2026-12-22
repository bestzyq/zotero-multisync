"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(root, ...parts), "utf8");

test("manifest, package.json and service version stay in sync", () => {
  const manifest = JSON.parse(read("addon", "manifest.json"));
  const pkg = JSON.parse(read("package.json"));
  const match = read("addon", "content", "service.js").match(/this\.version\s*=\s*"([^"]+)"/);

  assert.ok(match, "service.js must declare this.version");
  assert.equal(manifest.version, pkg.version);
  assert.equal(manifest.version, match[1]);

  // Release versions are MAJOR.MINOR.PATCH; dev/self-test builds append a fourth
  // numeric segment (0.3.5.1) instead of consuming the next release number.
  assert.match(manifest.version, /^\d+\.\d+\.\d+(\.\d+)?$/);
});
