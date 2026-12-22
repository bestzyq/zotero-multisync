const test = require("node:test");
const assert = require("node:assert");
const Util = require("../addon/content/lib/util.js");

test("formatLocalTimestamp formats ISO timestamps in local time", () => {
  const oldTZ = process.env.TZ;
  process.env.TZ = "Asia/Shanghai";
  try {
    assert.equal(
      Util.formatLocalTimestamp("2026-12-22T06:48:24.643Z"),
      "2026-12-22 14:48:24"
    );
  }
  finally {
    if (oldTZ === undefined) delete process.env.TZ;
    else process.env.TZ = oldTZ;
  }
});

test("formatLocalTimestamp handles empty and invalid values", () => {
  assert.equal(Util.formatLocalTimestamp(null), "");
  assert.equal(Util.formatLocalTimestamp(""), "");
  assert.equal(Util.formatLocalTimestamp("not-a-date"), "not-a-date");
});
