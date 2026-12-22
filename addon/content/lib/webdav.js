(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./util.js"), require("./http.js"));
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.WebDav = factory(root.ZMS.Util, root.ZMS.Http);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util, Http) {
  "use strict";

  function joinUrlPath(base, relPath) {
    const encoded = String(relPath || "")
      .split("/")
      .filter(Boolean)
      .map(segment => encodeURIComponent(segment))
      .join("/");
    return base + encoded;
  }

  class WebDavStore {
    constructor(options) {
      if (!options || !options.url) {
        throw new Util.ZmsError("WebDAV 配置缺少 URL", "ERR_BAD_CONFIG");
      }
      this.name = options.name || "WebDAV";
      let base = String(options.url).trim();
      if (!base.endsWith("/")) {
        base += "/";
      }
      this.baseUrl = base;
      this.username = options.username || "";
      this.password = options.password || "";
      this.timeoutMs = options.timeoutMs || 120000;
      this.userAgent = options.userAgent || "Zotero/8.0";
      this.maxFileBytes = Number(options.maxFileBytes) || 0;
      this._authHeader = this.username || this.password
        ? "Basic " + Util.utf8ToBase64(`${this.username}:${this.password}`)
        : null;
      this._ensuredDirs = new Set();
    }

    _url(path) {
      return joinUrlPath(this.baseUrl, path);
    }

    _headers(extra) {
      const headers = {
        "User-Agent": this.userAgent
      };
      Object.assign(headers, extra || {});
      if (this._authHeader && !headers.Authorization) {
        headers.Authorization = this._authHeader;
      }
      return headers;
    }

    async _fetch(method, path, options = {}) {
      const url = this._url(path);
      return Http.request({
        method,
        url,
        headers: this._headers(options.headers),
        body: options.body,
        binary: options.binary !== undefined ? options.binary : method === "GET",
        timeoutMs: options.timeoutMs || this.timeoutMs
      });
    }

    async _httpError(response, method, path) {
      let body = "";
      try {
        body = (await response.text()).slice(0, 300);
      }
      catch (e) {}
      const detail = body ? `：${body}` : "";
      return new Util.HttpError(
        response.status,
        `WebDAV ${method} ${path} 返回 ${response.status}${detail}`
      );
    }

    async get(path) {
      const response = await this._fetch("GET", path);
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
      const body = '<?xml version="1.0" encoding="utf-8"?>'
        + '<d:propfind xmlns:d="DAV:"><d:prop>'
        + "<d:getetag/><d:getcontentlength/>"
        + "</d:prop></d:propfind>";
      const response = await this._fetch("PROPFIND", path, {
        headers: {
          Depth: "0",
          "Content-Type": "application/xml; charset=utf-8"
        },
        body
      });
      if (response.status === 404) {
        return { exists: false, etag: null, size: null };
      }
      if (response.status === 405 || response.status === 501) {
        return this._headByHead(path);
      }
      if (response.status !== 207 && response.status !== 200) {
        throw await this._httpError(response, "PROPFIND", path);
      }
      const text = await response.text();
      if (/<[^>]*status[^>]*>[^<]*404/i.test(text)) {
        return { exists: false, etag: null, size: null };
      }
      const etagMatch = /<[^>]*getetag[^>]*>([\s\S]*?)<\/[^>]*getetag>/i.exec(text);
      const lengthMatch = /<[^>]*getcontentlength[^>]*>([\s\S]*?)<\/[^>]*getcontentlength>/i.exec(text);
      const etag = etagMatch
        ? Util.normalizeEtag(Util.decodeXmlEntities(etagMatch[1].trim()))
        : null;
      const size = lengthMatch ? parseInt(Util.decodeXmlEntities(lengthMatch[1].trim()), 10) : null;
      const exists = !!(etagMatch || lengthMatch || /<[^>]*response/i.test(text));
      return { exists, etag, size: Number.isNaN(size) ? null : size };
    }

    async _headByHead(path) {
      const response = await this._fetch("HEAD", path);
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

    async _ensureParentDirs(path) {
      const segments = String(path || "").split("/").filter(Boolean);
      segments.pop();
      let current = "";
      for (const segment of segments) {
        current = current ? `${current}/${segment}` : segment;
        if (this._ensuredDirs.has(current)) {
          continue;
        }
        try {
          const existing = await this.head(current);
          if (existing && existing.exists) {
            this._ensuredDirs.add(current);
            continue;
          }
        }
        catch (e) {}
        const response = await this._fetch("MKCOL", current);
        if (response.status === 200 || response.status === 201
            || response.status === 204 || response.status === 301 || response.status === 302
            || response.status === 405) {
          this._ensuredDirs.add(current);
          continue;
        }
        throw await this._httpError(response, "MKCOL", current);
      }
    }

    async put(path, bytes, options = {}) {
      if (this.maxFileBytes && bytes && bytes.byteLength > this.maxFileBytes) {
        const limitMb = Math.round(this.maxFileBytes / (1024 * 1024) * 100) / 100;
        const sizeMb = Math.round(bytes.byteLength / (1024 * 1024) * 100) / 100;
        throw new Util.ZmsError(
          `文件大小 ${sizeMb} MB 超过当前同步源单文件上限 ${limitMb} MB`,
          "ERR_FILE_TOO_LARGE"
        );
      }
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
      await this._ensureParentDirs(path);
      let response = await this._fetch("PUT", path, { headers, body: bytes });
      if (response.status === 409) {
        // Parent collection missing on some servers; create dirs and retry once.
        this._ensuredDirs.clear();
        await this._ensureParentDirs(path);
        response = await this._fetch("PUT", path, { headers, body: bytes });
      }
      if (response.status === 412) {
        throw new Util.PreconditionFailedError(`WebDAV PUT ${path} 前置条件失败`);
      }
      if (response.status === 400 || response.status === 501) {
        if (conditional) {
          throw new Util.ConditionalUnsupportedError(
            `WebDAV 服务器不支持条件写入（${response.status}）`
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
      const response = await this._fetch("DELETE", path, { headers });
      if (response.status === 200 || response.status === 204 || response.status === 404) {
        return;
      }
      throw await this._httpError(response, "DELETE", path);
    }

    async test() {
      const body = '<?xml version="1.0" encoding="utf-8"?>'
        + '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';
      const response = await this._fetch("PROPFIND", "", {
        headers: {
          Depth: "0",
          "Content-Type": "application/xml; charset=utf-8"
        },
        body
      });
      if (response.status === 207 || response.status === 200) {
        return true;
      }
      if (response.status === 401 || response.status === 403) {
        throw new Util.HttpError(response.status, "WebDAV 认证失败或没有访问权限");
      }
      throw await this._httpError(response, "PROPFIND", "/");
    }
  }

  return { WebDavStore };
});
