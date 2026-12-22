(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./util.js"), require("./http.js"));
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.S3 = factory(root.ZMS.Util, root.ZMS.Http);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util, Http) {
  "use strict";

  function encodeKeyPath(key) {
    return String(key || "")
      .split("/")
      .filter(segment => segment !== "")
      .map(segment => encodeURIComponent(segment))
      .join("/");
  }

  function amzDate(date) {
    const iso = date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
    return iso;
  }

  class S3Store {
    constructor(options) {
      if (!options || !options.endpoint) {
        throw new Util.ZmsError("S3 配置缺少 Endpoint", "ERR_BAD_CONFIG");
      }
      if (!options.bucket) {
        throw new Util.ZmsError("S3 配置缺少 Bucket", "ERR_BAD_CONFIG");
      }
      if (!options.accessKeyId || !options.secretAccessKey) {
        throw new Util.ZmsError("S3 配置缺少 Access Key / Secret Key", "ERR_BAD_CONFIG");
      }
      this.name = options.name || "S3";
      this.endpoint = new URL(String(options.endpoint).trim());
      this.region = options.region || "us-east-1";
      this.bucket = options.bucket;
      this.accessKeyId = options.accessKeyId;
      this.secretAccessKey = options.secretAccessKey;
      this.sessionToken = options.sessionToken || "";
      this.forcePathStyle = options.forcePathStyle !== false;
      this.timeoutMs = options.timeoutMs || 120000;
      this.userAgent = options.userAgent || "Zotero/8.0";
    }

    _requestTarget(key) {
      const endpoint = this.endpoint;
      const encodedKey = encodeKeyPath(key);
      if (this.forcePathStyle) {
        const basePath = endpoint.pathname.replace(/\/+$/, "");
        const encodedBucket = encodeURIComponent(this.bucket);
        const path = `${basePath}/${encodedBucket}${encodedKey ? "/" + encodedKey : ""}`;
        return {
          url: `${endpoint.protocol}//${endpoint.host}${path}`,
          canonicalUri: path || "/",
          host: endpoint.host
        };
      }
      const host = `${this.bucket}.${endpoint.hostname}${endpoint.port ? ":" + endpoint.port : ""}`;
      const basePath = endpoint.pathname.replace(/\/+$/, "");
      const path = `${basePath}/${encodedKey}`;
      return {
        url: `${endpoint.protocol}//${host}${path || "/"}`,
        canonicalUri: path || "/",
        host
      };
    }

    async _sign(method, target, payloadBytes, amzDateStr, payloadHash) {
      const date = amzDateStr.slice(0, 8);
      const headersToSign = {
        host: target.host,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDateStr
      };
      if (this.sessionToken) {
        headersToSign["x-amz-security-token"] = this.sessionToken;
      }
      const headerNames = Object.keys(headersToSign).sort();
      const canonicalHeaders = headerNames
        .map(name => `${name}:${String(headersToSign[name]).trim()}\n`)
        .join("");
      const signedHeaders = headerNames.join(";");
      const canonicalRequest = [
        method,
        target.canonicalUri,
        "",
        canonicalHeaders,
        signedHeaders,
        payloadHash
      ].join("\n");
      const canonicalRequestHash = await Util.sha256Hex(canonicalRequest);
      const scope = `${date}/${this.region}/s3/aws4_request`;
      const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDateStr,
        scope,
        canonicalRequestHash
      ].join("\n");

      const kDate = await Util.hmacSha256(Util.utf8Encode("AWS4" + this.secretAccessKey), date);
      const kRegion = await Util.hmacSha256(kDate, this.region);
      const kService = await Util.hmacSha256(kRegion, "s3");
      const kSigning = await Util.hmacSha256(kService, "aws4_request");
      const signatureBytes = await Util.hmacSha256(kSigning, stringToSign);
      const signature = Util.bytesToHex(signatureBytes);

      return {
        Authorization: `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, `
          + `SignedHeaders=${signedHeaders}, Signature=${signature}`,
        "x-amz-content-sha256": payloadHash,
        "x-amz-date": amzDateStr,
        ...(this.sessionToken ? { "x-amz-security-token": this.sessionToken } : {})
      };
    }

    async _request(method, key, options = {}) {
      const target = this._requestTarget(key);
      const payload = options.body !== undefined ? options.body : new Uint8Array(0);
      const payloadHash = await Util.sha256Hex(payload);
      const dateStr = amzDate(new Date());
      const authHeaders = await this._sign(method, target, payload, dateStr, payloadHash);
      const headers = Object.assign({}, authHeaders, options.headers || {}, {
        "User-Agent": this.userAgent
      });
      return Http.request({
        method,
        url: target.url,
        headers,
        body: method === "PUT" || method === "POST" ? payload : undefined,
        binary: method === "GET",
        timeoutMs: options.timeoutMs || this.timeoutMs
      });
    }

    async _httpError(response, method, key) {
      let body = "";
      try {
        body = (await response.text()).slice(0, 300);
      }
      catch (e) {}
      const detail = body ? `：${body}` : "";
      return new Util.HttpError(
        response.status,
        `S3 ${method} ${key} 返回 ${response.status}${detail}`
      );
    }

    async get(path) {
      const response = await this._request("GET", path);
      if (response.status === 404) {
        return null;
      }
      if (response.status !== 200) {
        throw await this._httpError(response, "GET", path);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      return {
        bytes,
        etag: Util.normalizeEtag(response.headers.get("etag"))
      };
    }

    async head(path) {
      const response = await this._request("HEAD", path);
      if (response.status === 404) {
        return { exists: false, etag: null, size: null };
      }
      if (response.status !== 200) {
        throw await this._httpError(response, "HEAD", path);
      }
      const len = response.headers.get("content-length");
      return {
        exists: true,
        etag: Util.normalizeEtag(response.headers.get("etag")),
        size: len === null ? null : parseInt(len, 10)
      };
    }

    async put(path, bytes, options = {}) {
      const headers = {
        "Content-Type": options.contentType || "application/octet-stream"
      };
      let conditional = false;
      if (options.ifMatch) {
        headers["If-Match"] = `"${Util.normalizeEtag(options.ifMatch)}"`;
        conditional = true;
      }
      if (options.ifNoneMatch) {
        headers["If-None-Match"] = options.ifNoneMatch;
        conditional = true;
      }
      const response = await this._request("PUT", path, { headers, body: bytes });
      if (response.status === 412) {
        throw new Util.PreconditionFailedError(`S3 PUT ${path} 前置条件失败`);
      }
      if (response.status === 400 || response.status === 501) {
        if (conditional) {
          throw new Util.ConditionalUnsupportedError(
            `S3 服务端不支持条件写入（${response.status}）`
          );
        }
        throw await this._httpError(response, "PUT", path);
      }
      if (response.status !== 200 && response.status !== 201 && response.status !== 204) {
        throw await this._httpError(response, "PUT", path);
      }
      return {
        etag: Util.normalizeEtag(response.headers.get("etag"))
      };
    }

    async delete(path, options = {}) {
      const headers = {};
      if (options.ifMatch) {
        headers["If-Match"] = `"${Util.normalizeEtag(options.ifMatch)}"`;
      }
      const response = await this._request("DELETE", path, { headers });
      if (response.status === 200 || response.status === 204 || response.status === 404) {
        return;
      }
      throw await this._httpError(response, "DELETE", path);
    }

    async test() {
      const result = await this.head("__zotero_multisync_probe__");
      return !result.exists;
    }
  }

  return { S3Store };
});
