"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

test("Http.request uses Zotero.HTTP.request with binary body and arraybuffer response", async () => {
  const calls = [];
  global.Zotero = {
    HTTP: {
      async request(method, url, options) {
        calls.push({ method, url, options });
        const resp = options.responseType === "arraybuffer"
          ? Uint8Array.from([104, 105]).buffer
          : undefined;
        return {
          status: 201,
          responseType: options.responseType,
          response: resp,
          responseText: options.responseType === "arraybuffer" ? undefined : "ok",
          getResponseHeader(name) {
            return name.toLowerCase() === "etag" ? '"etag-1"' : null;
          }
        };
      }
    }
  };
  try {
    const Http = require("../addon/content/lib/http.js");
    assert.equal(Http.hasZoteroHttp(), true);

    const body = Uint8Array.from([1, 2, 3]);
    const response = await Http.request({
      method: "PUT",
      url: "https://example.test/manifest.json",
      headers: {
        "User-Agent": "Zotero/10.0.11",
        "Content-Type": "application/json"
      },
      body
    });
    assert.equal(response.status, 201);
    assert.equal(response.headers.get("ETag"), '"etag-1"');
    assert.equal(await response.text(), "ok");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "PUT");
    assert.equal(calls[0].options.headers["User-Agent"], "Zotero/10.0.11");
    assert.equal(calls[0].options.successCodes, false);
    assert.ok(calls[0].options.body instanceof ArrayBuffer);
    assert.deepEqual(Array.from(new Uint8Array(calls[0].options.body)), [1, 2, 3]);

    const getResp = await Http.request({
      method: "GET",
      url: "https://example.test/file",
      headers: { "User-Agent": "Zotero/10.0.11" },
      binary: true
    });
    assert.equal(calls[1].options.responseType, "arraybuffer");
    assert.equal(await getResp.text(), "hi");
    assert.deepEqual(new Uint8Array(await getResp.arrayBuffer()), Uint8Array.from([104, 105]));
  }
  finally {
    delete global.Zotero;
  }
});

test("Http.request handles cross-realm ArrayBuffer responses from Zotero XHR", async () => {
  const vm = require("node:vm");
  const foreignBuffer = vm.runInNewContext("new Uint8Array([123, 34, 97, 34, 58, 49, 125]).buffer");
  assert.equal(foreignBuffer instanceof ArrayBuffer, false);
  global.Zotero = {
    HTTP: {
      async request() {
        return {
          status: 200,
          responseType: "arraybuffer",
          response: foreignBuffer,
          getResponseHeader() { return null; }
        };
      }
    }
  };
  try {
    const Http = require("../addon/content/lib/http.js");
    const response = await Http.request({
      method: "GET",
      url: "https://example.test/manifest.prop",
      headers: { "User-Agent": "Zotero/10.0.11" },
      binary: true
    });
    const text = await response.text();
    assert.equal(text, '{"a":1}');
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      Uint8Array.from([123, 34, 97, 34, 58, 49, 125])
    );
  }
  finally {
    delete global.Zotero;
  }
});

test("Http.request throws ZmsError on network failure", async () => {
  global.Zotero = {
    HTTP: {
      async request() {
        throw new Error("offline");
      }
    }
  };
  try {
    const Http = require("../addon/content/lib/http.js");
    await assert.rejects(
      () => Http.request({ method: "GET", url: "https://example.test/" }),
      e => e.code === "ERR_NETWORK" && /offline/.test(e.message)
    );
  }
  finally {
    delete global.Zotero;
  }
});
