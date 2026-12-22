"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const markupPath = path.join(__dirname, "..", "addon", "content", "preferences.xhtml");

/**
 * Zotero parses a pane with MozXULElement.parseXULToFragment(), i.e. strict XML.
 * A raw `&` (as in `a && b`) makes the whole pane fail to load: Zotero logs
 * "not well-formed XHTML", the sidebar item appears, but clicking it keeps the
 * previously shown pane. Guard against that class of mistake.
 */
test("preferences.xhtml is well-formed enough for parseXULToFragment", () => {
  const markup = fs.readFileSync(markupPath, "utf8");
  const rawAmpersands = markup.match(/&(?![a-zA-Z]+;|#\d+;)/g) || [];
  assert.deepEqual(rawAmpersands, [], "escape & as &amp; in pane markup");
});

test("preferences pane does not duplicate Zotero's pane heading", () => {
  // Zotero 10 inserts an <h1> with the pane label above the pane markup, so a
  // pane must not carry its own page title.
  const markup = fs.readFileSync(markupPath, "utf8");
  assert.doesNotMatch(markup, /<html:h2>\s*多源同步\s*<\/html:h2>/);
});
