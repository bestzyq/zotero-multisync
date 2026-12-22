"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const Util = require("../addon/content/lib/util.js");
const Repo = require("../addon/content/lib/repo.js");
const { WebDavStore } = require("../addon/content/lib/webdav.js");
const { S3Store } = require("../addon/content/lib/s3.js");

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch((e) => {
        res.statusCode = 500;
        res.end(String(e && e.stack || e));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise(r => server.close(r))
      });
    });
  });
}

async function makeWebDavMock() {
  const files = new Map();
  const dirs = new Set(["/dav"]);
  const root = "/dav/";
  let counter = 0;
  const expectedAuth = "Basic " + Buffer.from("user:pass").toString("base64");
  const uaLog = [];

  const server = await startServer(async (req, res) => {
    uaLog.push(req.headers["user-agent"] || "");
    if (req.headers.authorization !== expectedAuth) {
      res.statusCode = 401;
      res.setHeader("WWW-Authenticate", 'Basic realm="dav"');
      res.end("Unauthorized");
      return;
    }
    if (!/Zotero\/\d/.test(req.headers["user-agent"] || "")) {
      res.statusCode = 403;
      res.end("Client type mismatch.");
      return;
    }

    const decodedPath = decodeURIComponent(req.url.split("?")[0]);
    const normalizedPath = decodedPath.length > 1 ? decodedPath.replace(/\/$/, "") : decodedPath;
    const isRoot = decodedPath === root || decodedPath === "/dav";
    const parentPath = normalizedPath.slice(0, normalizedPath.lastIndexOf("/")) || "/";

    if (req.method === "PROPFIND") {
      await readBody(req);
      if (isRoot) {
        res.statusCode = 207;
        res.setHeader("Content-Type", "application/xml");
        res.end('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>');
        return;
      }
      if (dirs.has(normalizedPath)) {
        res.statusCode = 207;
        res.setHeader("Content-Type", "application/xml");
        res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${decodedPath}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
        return;
      }
      const entry = files.get(decodedPath);
      if (!entry) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 207;
      res.setHeader("Content-Type", "application/xml");
      res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${decodedPath}</d:href><d:propstat><d:prop><d:getetag>"${entry.etag}"</d:getetag><d:getcontentlength>${entry.bytes.length}</d:getcontentlength></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
      return;
    }

    if (req.method === "GET" || req.method === "HEAD") {
      if (dirs.has(normalizedPath)) {
        res.statusCode = 207;
        res.setHeader("Content-Type", "application/xml");
        res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${decodedPath}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`);
        return;
      }
      const entry = files.get(decodedPath);
      if (!entry) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("ETag", `"${entry.etag}"`);
      res.setHeader("Content-Length", String(entry.bytes.length));
      if (req.method === "GET") {
        res.end(entry.bytes);
      }
      else {
        res.end();
      }
      return;
    }

    if (req.method === "MKCOL") {
      await readBody(req);
      if (dirs.has(normalizedPath)) {
        res.statusCode = 405;
        res.end("Method Not Allowed");
        return;
      }
      if (!dirs.has(parentPath)) {
        res.statusCode = 409;
        res.end("Conflict");
        return;
      }
      dirs.add(normalizedPath);
      res.statusCode = 201;
      res.end();
      return;
    }

    if (req.method === "PUT") {
      const body = await readBody(req);
      if (!/\.(zip|prop)$/i.test(normalizedPath)) {
        res.statusCode = 403;
        res.end("Client type mismatch.");
        return;
      }
      if (!dirs.has(parentPath)) {
        res.statusCode = 409;
        res.end("Conflict");
        return;
      }
      const existing = files.get(decodedPath);
      if (req.headers["if-none-match"] === "*" && existing) {
        res.statusCode = 412;
        res.end("Precondition Failed");
        return;
      }
      if (req.headers["if-match"]) {
        const expected = String(req.headers["if-match"]).replace(/^"|"$/g, "");
        if (!existing || existing.etag !== expected) {
          res.statusCode = 412;
          res.end("Precondition Failed");
          return;
        }
      }
      const etag = `etag-${++counter}`;
      files.set(decodedPath, { bytes: body, etag });
      res.statusCode = existing ? 204 : 201;
      res.setHeader("ETag", `"${etag}"`);
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      files.delete(decodedPath);
      res.statusCode = 204;
      res.end();
      return;
    }

    res.statusCode = 405;
    res.end("Method Not Allowed");
  });

  return { ...server, files, dirs, uaLog };
}

async function makeS3Mock(expectedBucket = "my-bucket", accessKey = "AKIAEXAMPLE", secretKey = "secret-example") {
  const objects = new Map();
  let counter = 0;
  const region = "us-east-1";
  const sha256 = b => crypto.createHash("sha256").update(b).digest("hex");
  const hmac = (key, data) => crypto.createHmac("sha256", key).update(data).digest();

  function verify(req, body) {
    const auth = req.headers.authorization || "";
    const m = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]+)$/.exec(auth);
    if (!m) return false;
    const [, ak, date, reqRegion, signedHeadersStr, signature] = m;
    if (ak !== accessKey || reqRegion !== region) return false;
    const amzDate = req.headers["x-amz-date"];
    if (!amzDate || !amzDate.startsWith(date)) return false;
    const payloadHash = req.headers["x-amz-content-sha256"];
    if (payloadHash !== sha256(body)) return false;
    const signedNames = signedHeadersStr.split(";");
    const canonicalHeaders = signedNames.map((name) => {
      let value = req.headers[name];
      if (name === "host") value = req.headers.host;
      if (Array.isArray(value)) value = value.join(",");
      return `${name}:${String(value || "").trim()}\n`;
    }).join("");
    const canonicalUri = req.url.split("?")[0];
    const canonicalRequest = [
      req.method,
      canonicalUri,
      "",
      canonicalHeaders,
      signedHeadersStr,
      payloadHash
    ].join("\n");
    const scope = `${date}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      scope,
      sha256(Buffer.from(canonicalRequest))
    ].join("\n");
    const kDate = hmac("AWS4" + secretKey, date);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, "s3");
    const kSigning = hmac(kService, "aws4_request");
    const expected = hmac(kSigning, stringToSign).toString("hex");
    return expected === signature;
  }

  const server = await startServer(async (req, res) => {
    const body = req.method === "PUT" || req.method === "POST" ? await readBody(req) : Buffer.alloc(0);
    if (!verify(req, body)) {
      res.statusCode = 403;
      res.end("<Error><Code>SignatureDoesNotMatch</Code></Error>");
      return;
    }
    const path = decodeURIComponent(req.url.split("?")[0]);
    const prefix = `/${expectedBucket}`;
    if (!path.startsWith(prefix)) {
      res.statusCode = 404;
      res.end("<Error><Code>NoSuchBucket</Code></Error>");
      return;
    }
    const key = path.slice(prefix.length + 1);
    const existing = objects.get(key);

    if (req.method === "GET" || req.method === "HEAD") {
      if (!existing) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader("ETag", `"${existing.etag}"`);
      res.setHeader("Content-Length", String(existing.bytes.length));
      if (req.method === "GET") {
        res.end(existing.bytes);
      }
      else {
        res.end();
      }
      return;
    }

    if (req.method === "PUT") {
      if (req.headers["if-none-match"] === "*" && existing) {
        res.statusCode = 412;
        res.end("<Error><Code>PreconditionFailed</Code></Error>");
        return;
      }
      if (req.headers["if-match"]) {
        const expected = String(req.headers["if-match"]).replace(/^"|"$/g, "");
        if (!existing || existing.etag !== expected) {
          res.statusCode = 412;
          res.end("<Error><Code>PreconditionFailed</Code></Error>");
          return;
        }
      }
      const etag = `s3etag-${++counter}`;
      objects.set(key, { bytes: body, etag });
      res.statusCode = 200;
      res.setHeader("ETag", `"${etag}"`);
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      objects.delete(key);
      res.statusCode = 204;
      res.end();
      return;
    }

    res.statusCode = 405;
    res.end();
  });

  return { ...server, objects };
}

test("WebDAV store: CRUD, conditional writes and RemoteRepo manifest", async () => {
  const mock = await makeWebDavMock();
  try {
    const store = new WebDavStore({
      name: "dav-test",
      url: `${mock.url}/dav/`,
      username: "user",
      password: "pass"
    });
    assert.equal(await store.test(), true);

    const repo = new Repo.RemoteRepo({ store, prefix: "zotero-multisync" });
    assert.equal(await repo.readManifest(), null);

    const manifest = {
      format: Repo.MANIFEST_FORMAT,
      formatVersion: 1,
      repoId: "repo-1",
      generation: 1,
      updatedAt: "2026-06-01T00:00:00.000Z",
      writer: "device-a",
      contentHash: "hash-1",
      objects: { item: {} },
      files: {},
      tombstones: { item: {} }
    };
    const created = await repo.writeManifest(manifest, { create: true });
    assert.ok(created.etag);
    assert.ok(mock.dirs.has("/dav/zotero-multisync"));
    assert.ok(mock.uaLog.length >= 2);
    assert.ok(mock.uaLog.every(ua => /Zotero\/\d/.test(ua)));

    const read = await repo.readManifest();
    assert.equal(read.manifest.generation, 1);
    assert.equal(read.manifest.repoId, "repo-1");
    assert.ok(read.etag);

    await assert.rejects(
      () => repo.writeManifest({ ...manifest, generation: 2 }, { create: true }),
      e => e instanceof Util.PreconditionFailedError
    );

    const updated = await repo.writeManifest(
      { ...manifest, generation: 2, contentHash: "hash-2" },
      { etag: read.etag, expectedContentHash: "hash-1" }
    );
    assert.ok(updated.etag);
    assert.equal((await repo.readManifest()).manifest.generation, 2);

    await assert.rejects(
      () => repo.writeManifest(
        { ...manifest, generation: 3, contentHash: "hash-3" },
        { etag: read.etag, expectedContentHash: "hash-1" }
      ),
      e => e instanceof Util.PreconditionFailedError
    );

    await repo.putFile("ATTACH01", Util.utf8Encode("blob-1"));
    assert.equal(Util.utf8Decode(await repo.getFile("ATTACH01")), "blob-1");
    const head = await store.head("zotero-multisync/files/ATTACH01.zip");
    assert.equal(head.exists, true);
    assert.equal(head.size, 6);
    assert.ok(head.etag);
    await repo.deleteFile("ATTACH01");
    assert.equal(await repo.getFile("ATTACH01"), null);
  }
  finally {
    await mock.close();
  }
});

test("WebDAV store enforces maxFileBytes when configured", async () => {
  const store = new WebDavStore({
    url: "https://example.test/dav/",
    username: "u",
    password: "p",
    maxFileBytes: 5
  });
  await assert.rejects(
    () => store.put("files/ABCD2345.zip", new Uint8Array(10)),
    e => e.code === "ERR_FILE_TOO_LARGE"
  );
});

test("WebDAV store: wrong credentials fail cleanly", async () => {
  const mock = await makeWebDavMock();
  try {
    const store = new WebDavStore({
      url: `${mock.url}/dav/`,
      username: "user",
      password: "wrong"
    });
    await assert.rejects(() => store.test(), e => e.status === 401);
  }
  finally {
    await mock.close();
  }
});

test("S3 store: SigV4 signing, CRUD, conditional writes and RemoteRepo manifest", async () => {
  const mock = await makeS3Mock();
  try {
    const store = new S3Store({
      name: "s3-test",
      endpoint: mock.url,
      region: "us-east-1",
      bucket: "my-bucket",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-example",
      forcePathStyle: true
    });
    assert.equal(await store.test(), true);

    const repo = new Repo.RemoteRepo({ store, prefix: "backup/zotero" });
    assert.equal(await repo.readManifest(), null);

    const manifest = {
      format: Repo.MANIFEST_FORMAT,
      formatVersion: 1,
      repoId: "repo-s3",
      generation: 1,
      updatedAt: "2026-06-01T00:00:00.000Z",
      writer: "device-a",
      contentHash: "hash-s3-1",
      objects: { item: {} },
      files: {},
      tombstones: { item: {} }
    };
    await repo.writeManifest(manifest, { create: true });
    const read = await repo.readManifest();
    assert.equal(read.manifest.repoId, "repo-s3");
    assert.ok(read.etag);

    await assert.rejects(
      () => repo.writeManifest({ ...manifest, generation: 2 }, { create: true }),
      e => e instanceof Util.PreconditionFailedError
    );
    await repo.writeManifest(
      { ...manifest, generation: 2, contentHash: "hash-s3-2" },
      { etag: read.etag, expectedContentHash: "hash-s3-1" }
    );
    assert.equal((await repo.readManifest()).manifest.generation, 2);

    await repo.putFile("ATTACH01", Util.utf8Encode("blob-s3"));
    assert.equal(Util.utf8Decode(await repo.getFile("ATTACH01")), "blob-s3");
    const head = await store.head("backup/zotero/files/ATTACH01.zip");
    assert.equal(head.exists, true);
    assert.equal(head.size, 7);
    await repo.deleteFile("ATTACH01");
    assert.equal(await repo.getFile("ATTACH01"), null);
  }
  finally {
    await mock.close();
  }
});

test("RemoteRepo read-checks before writes when server ignores conditional headers", async () => {
  const { MemoryStore } = require("./helpers.js");
  class IgnoringStore extends MemoryStore {
    async put(path, bytes) {
      const etag = `etag-${++this.counter}`;
      this.data.set(path, { bytes: Uint8Array.from(bytes), etag });
      return { etag };
    }
  }
  const store = new IgnoringStore();
  const repo = new Repo.RemoteRepo({ store, prefix: "zotero-multisync" });
  const manifest = {
    format: Repo.MANIFEST_FORMAT,
    formatVersion: 1,
    repoId: "repo-1",
    generation: 1,
    updatedAt: "2026-06-01T00:00:00.000Z",
    writer: "device-a",
    contentHash: "hash-1",
    objects: { item: {} },
    files: {},
    tombstones: { item: {} }
  };
  await repo.writeManifest(manifest, { create: true, expectedContentHash: null });
  await assert.rejects(
    () => repo.writeManifest({ ...manifest, generation: 2 }, { create: true, expectedContentHash: null }),
    e => e instanceof Util.PreconditionFailedError
  );
  await assert.rejects(
    () => repo.writeManifest(
      { ...manifest, generation: 2, contentHash: "hash-2" },
      { etag: "stale-etag", expectedContentHash: "stale-hash" }
    ),
    e => e instanceof Util.PreconditionFailedError
  );
  await repo.writeManifest(
    { ...manifest, generation: 2, contentHash: "hash-2" },
    { etag: "anything", expectedContentHash: "hash-1" }
  );
  assert.equal((await repo.readManifest()).manifest.generation, 2);
});

test("S3 store: wrong secret fails with 403", async () => {
  const mock = await makeS3Mock();
  try {
    const store = new S3Store({
      endpoint: mock.url,
      region: "us-east-1",
      bucket: "my-bucket",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "wrong-secret",
      forcePathStyle: true
    });
    await assert.rejects(() => store.test(), e => e.status === 403);
  }
  finally {
    await mock.close();
  }
});
