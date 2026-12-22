/*
 * 360AI云盘 OAuth / OpenAPI client.
 * OAuth flow, signing and endpoints are adapted from Qihoo360/zotero-yunpan-sync
 * (MIT License, Copyright (c) 2026 360aiyunpan).
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./util.js"), require("./http.js"));
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.Cloud360 = factory(root.ZMS.Util, root.ZMS.Http);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util, Http) {
  "use strict";

  const OAUTH_ISSUER = "https://mcp.yunpan.com";
  const OPENAPI_URL = "https://openapi.eyun.360.cn/intf.php";
  const DEFAULT_WEBDAV_URL = "https://openapi.eyun.360.cn/dav";
  const OAUTH_REDIRECT_URI = "zotero://yunpan-sync";
  const CLIENT_ENV = "zotero";
  const CLIENT_SRC = "zotero-yunpan-sync";
  const SIGNING_SECRET = "e7b24b112a44fdd9ee93bdf998c6ca0e";
  const DEFAULT_MAX_UPLOAD_BYTES = 300 * 1024 * 1024;

  function debugLog(message, log) {
    const text = `360: ${message}`;
    try {
      if (typeof Zotero !== "undefined" && Zotero.debug) {
        Zotero.debug(`[Zotero MultiSync] ${text}`);
      }
    }
    catch (e) {}
    if (typeof log === "function") {
      log(text);
    }
  }

  // ---- MD5 (pure JS, UTF-8) ----
  function md5Hex(value) {
    const bytes = Array.from(Util.utf8Encode(String(value)));
    const origLen = bytes.length * 8;
    bytes.push(0x80);
    while (bytes.length % 64 !== 56) bytes.push(0);
    const lenLow = origLen >>> 0;
    const lenHigh = Math.floor(origLen / 0x100000000) >>> 0;
    for (let i = 0; i < 4; i++) bytes.push((lenLow >>> (8 * i)) & 0xff);
    for (let i = 0; i < 4; i++) bytes.push((lenHigh >>> (8 * i)) & 0xff);

    let a0 = 0x67452301;
    let b0 = 0xefcdab89;
    let c0 = 0x98badcfe;
    let d0 = 0x10325476;
    const S = [
      7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
      5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
      4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
      6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21
    ];
    const K = new Array(64);
    for (let i = 0; i < 64; i++) {
      K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
    }
    const add = (x, y) => (x + y) >>> 0;
    const rol = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;
    for (let offset = 0; offset < bytes.length; offset += 64) {
      const M = new Array(16);
      for (let i = 0; i < 16; i++) {
        const j = offset + i * 4;
        M[i] = (bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24)) >>> 0;
      }
      let A = a0, B = b0, C = c0, D = d0;
      for (let i = 0; i < 64; i++) {
        let F, g;
        if (i < 16) { F = (B & C) | (~B & D); g = i; }
        else if (i < 32) { F = (D & B) | (~D & C); g = (5 * i + 1) % 16; }
        else if (i < 48) { F = B ^ C ^ D; g = (3 * i + 5) % 16; }
        else { F = C ^ (B | ~D); g = (7 * i) % 16; }
        const tmp = D;
        D = C;
        C = B;
        B = add(B, rol(add(add(A, F >>> 0), add(K[i], M[g])), S[i]));
        A = tmp;
      }
      a0 = add(a0, A); b0 = add(b0, B); c0 = add(c0, C); d0 = add(d0, D);
    }
    const out = [];
    for (const word of [a0, b0, c0, d0]) {
      for (let i = 0; i < 4; i++) out.push((word >>> (8 * i)) & 0xff);
    }
    return out.map(b => b.toString(16).padStart(2, "0")).join("");
  }

  function phpEncode(value) {
    return encodeURIComponent(String(value))
      .replace(/%20/g, "+")
      .replace(/[!'()*~]/g, c => "%" + c.charCodeAt(0).toString(16).toUpperCase());
  }

  function signParams(params) {
    const keys = Object.keys(params).sort();
    const text = keys.map(key => `${key}=${phpEncode(params[key])}`).join("&");
    return md5Hex(text + SIGNING_SECRET);
  }

  function randomBase64Url(size) {
    const bytes = new Uint8Array(size);
    crypto.getRandomValues(bytes);
    return Util.bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  async function sha256Base64Url(value) {
    const digest = await crypto.subtle.digest("SHA-256", Util.utf8Encode(value));
    return Util.bytesToBase64(new Uint8Array(digest))
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }

  function numericErrno(value) {
    if (typeof value === "number" && Number.isSafeInteger(value)) return value;
    if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value);
    return undefined;
  }

  function accessTokenExpiresAt(value) {
    const expiry = Number(value);
    if (!Number.isFinite(expiry) || expiry <= 0) return Date.now() + 3600000;
    if (expiry > 1000000000000) return expiry;
    if (expiry > 1000000000) return expiry * 1000;
    return Date.now() + expiry * 1000;
  }

  function normalizeMaxFileBytes(value) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
    if (typeof value === "string" && /^\d+$/.test(value)) {
      const number = Number(value);
      return Number.isSafeInteger(number) && number >= 0 ? number : undefined;
    }
    return undefined;
  }

  function trustedEndpoint(value, issuer, fallbackPath) {
    let candidate = value;
    if (typeof candidate !== "string" || !candidate) candidate = issuer + fallbackPath;
    const url = new URL(candidate);
    const issuerUrl = new URL(issuer);
    if (url.origin !== issuerUrl.origin || url.username || url.password || url.hash) {
      throw new Error("OAuth 服务返回了不受信任的地址");
    }
    return url.toString();
  }

  function parseOAuthCallbackUri(uri) {
    const spec = typeof uri === "string" ? uri : uri && (uri.spec || uri.toString());
    if (!spec || typeof spec !== "string") return null;
    let parsed;
    try {
      parsed = new URL(spec);
    }
    catch (e) {
      return null;
    }
    if (String(parsed.protocol).toLowerCase() !== "zotero:"
        || String(parsed.hostname).toLowerCase() !== "yunpan-sync"
        || parsed.username || parsed.password || parsed.port || parsed.hash
        || (parsed.pathname !== "" && parsed.pathname !== "/")) {
      return null;
    }
    const params = Object.create(null);
    for (const [key, value] of parsed.searchParams.entries()) {
      if (Object.prototype.hasOwnProperty.call(params, key)) return null;
      params[key] = value;
    }
    return params;
  }

  class Cloud360Auth {
    constructor(options = {}) {
      this.http = options.http || Http;
      this.loadSession = options.loadSession || (() => null);
      this.saveSession = options.saveSession || (() => {});
      this.log = options.log || null;
      this.pendingOAuth = null;
      this._protocol = null;
    }

    _debug(message) {
      debugLog(message, this.log);
    }

    async _request(method, url, options = {}) {
      const response = await this.http.request({
        method,
        url,
        headers: options.headers || {},
        body: options.body,
        timeoutMs: options.timeoutMs || 20000
      });
      return response;
    }

    async _requestJson(method, url, options = {}) {
      const response = await this._request(method, url, options);
      let text = "";
      try {
        text = await response.text();
      }
      catch (e) {}
      let json = null;
      if (text) {
        try {
          json = JSON.parse(text);
        }
        catch (e) {}
      }
      return { status: response.status, text, json };
    }

    _registerProtocol() {
      if (this._protocol) return true;
      try {
        const handler = Services.io.getProtocolHandler("zotero");
        const extensions = handler.wrappedJSObject && handler.wrappedJSObject._extensions;
        if (!extensions) return false;
        const existing = extensions[OAUTH_REDIRECT_URI] || null;
        const self = this;
        const protocol = {
          noContent: true,
          doAction(uri) {
            if (self._receiveOAuthCallback(uri)) return;
            if (existing && typeof existing.doAction === "function") {
              return existing.doAction(uri);
            }
          },
          newChannel(uri) {
            if (self._receiveOAuthCallback(uri)) return;
            if (existing && typeof existing.newChannel === "function") {
              return existing.newChannel(uri);
            }
          }
        };
        extensions[OAUTH_REDIRECT_URI] = protocol;
        if (extensions[OAUTH_REDIRECT_URI] !== protocol) return false;
        this._protocol = {
          extensions,
          protocol,
          existing
        };
        return true;
      }
      catch (e) {
        this._debug("register protocol failed: " + (e && e.message));
        return false;
      }
    }

    _unregisterProtocol() {
      const state = this._protocol;
      this._protocol = null;
      if (!state) return;
      try {
        if (state.extensions[OAUTH_REDIRECT_URI] === state.protocol) {
          if (state.existing) {
            state.extensions[OAUTH_REDIRECT_URI] = state.existing;
          }
          else {
            delete state.extensions[OAUTH_REDIRECT_URI];
          }
        }
      }
      catch (e) {}
    }

    _cancelPendingOAuth(message) {
      const pending = this.pendingOAuth;
      if (!pending) return;
      this.pendingOAuth = null;
      clearTimeout(pending.timer);
      pending.rejectCancellation(new Error(message));
    }

    _receiveOAuthCallback(uri) {
      const pending = this.pendingOAuth;
      if (!pending || !pending.waiting) return false;
      try {
        const params = parseOAuthCallbackUri(uri);
        if (!params || !params.state || params.state !== pending.state) return false;
        if (Date.now() >= pending.expiresAt) {
          this._cancelPendingOAuth("等待 OAuth 授权超时");
          return true;
        }
        pending.waiting = false;
        clearTimeout(pending.timer);
        try {
          const win = Zotero.getMainWindow && Zotero.getMainWindow();
          if (win && win.focus) win.focus();
        }
        catch (e) {}
        pending.resolveCallback(params);
        return true;
      }
      catch (e) {
        return false;
      }
    }

    async _oauthStep(pending, operation) {
      const value = await Promise.race([operation, pending.cancellation]);
      if (this.pendingOAuth !== pending) throw new Error("OAuth 授权已取消");
      return value;
    }

    _reloginError() {
      const error = new Error("360AI云盘授权已失效，请重新登录");
      error.reloginRequired = true;
      return error;
    }

    async _exchangeOAuthCode(oauthCode) {
      const url = new URL(OPENAPI_URL);
      const params = {
        method: "Oauth.getAccessTokenByOauthCode",
        oauth_code: oauthCode,
        client_env: CLIENT_ENV,
        client_src: CLIENT_SRC,
        grant_type: "authorization_code",
        sub_channel: ""
      };
      Object.keys(params).forEach(key => url.searchParams.set(key, params[key]));
      const result = await this._requestJson("GET", url.toString(), {
        headers: { Accept: "application/json" }
      });
      const token = result.json;
      if (numericErrno(token && token.errno) === 311) throw this._reloginError();
      const status = result.status;
      if ((status < 200 || status >= 300) || !token || numericErrno(token.errno) !== 0
          || !token.data || !token.data.access_token || !token.data.qid) {
        throw new Error("360AI云盘授权刷新失败，请稍后重试");
      }
      return {
        access_token: token.data.access_token,
        qid: String(token.data.qid),
        oauth_code: oauthCode,
        expires_at: accessTokenExpiresAt(token.data.access_token_expire)
      };
    }

    async _requestAuthenticated(session, method, signed) {
      let current = Object.assign({}, session);
      if (current.expires_at && Date.now() >= Number(current.expires_at) - 60000) {
        current = await this._renewSession(current);
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        const url = new URL(OPENAPI_URL);
        const params = {
          method,
          access_token: current.access_token,
          qid: current.qid,
          sub_channel: ""
        };
        Object.keys(params).forEach(key => url.searchParams.set(key, params[key]));
        if (signed) {
          url.searchParams.set("sign", signParams({
            method,
            access_token: current.access_token,
            qid: current.qid
          }));
        }
        const result = await this._requestJson("GET", url.toString(), {
          headers: {
            "Access-Token": current.access_token,
            Accept: "application/json"
          }
        });
        const detail = result.json;
        const errno = numericErrno(detail && detail.errno);
        const expired = result.status === 401 || errno === 311
          || /expired[_\s-]*token|token[_\s-]*expired/i.test(JSON.stringify(detail || {}));
        if (attempt === 0 && expired) {
          current = await this._renewSession(current);
          continue;
        }
        if (result.status < 200 || result.status >= 300 || errno !== 0 || !detail.data) {
          const message = detail && (detail.errmsg || detail.message || detail.error);
          throw new Error(`360AI云盘接口 ${method} 失败${message ? "：" + message : `（HTTP ${result.status}）`}`);
        }
        Object.assign(session, current);
        return detail.data;
      }
      throw new Error(`360AI云盘接口 ${method} 失败`);
    }

    async _renewSession(session) {
      if (!session.oauth_code) throw this._reloginError();
      const renewed = await this._exchangeOAuthCode(session.oauth_code);
      if (renewed.qid !== String(session.qid)) throw this._reloginError();
      Object.assign(session, renewed);
      return session;
    }

    async _requestLoginInfo(session) {
      const data = await this._requestAuthenticated(session, "Webdav.getLoginInfo", false);
      const maxFileBytes = normalizeMaxFileBytes(data.max_file_bytes);
      return {
        webdavUrl: String(data.webdav_url || "").replace(/\/+$/, ""),
        username: String(data.username || "").trim(),
        mobile: String(data.mobile || "").trim(),
        loginIdentity: String(data.login_identity || "").trim(),
        maxFileBytes: maxFileBytes === undefined ? DEFAULT_MAX_UPLOAD_BYTES : maxFileBytes
      };
    }

    async _requestUserProfile(session) {
      try {
        const data = await this._requestAuthenticated(session, "User.getUserDetail", true);
        return {
          userName: String(data.userName || "").trim(),
          nickName: String(data.nickName || "").trim(),
          mobile: String(data.mobile || "").trim(),
          isVip: data.is_vip === true || data.is_vip === 1 || data.is_vip === "1",
          vipLabel: data.is_vip ? String(data.vip_desc || "会员") : "普通用户",
          usedBytes: Number(data.used_size) || 0,
          totalBytes: Number(data.total_size) || 0,
          availableBytes: Number(data.available_size) || 0
        };
      }
      catch (e) {
        this._debug("account profile unavailable: " + (e && e.message));
        return null;
      }
    }

    async authorize() {
      if (this.pendingOAuth) throw new Error("OAuth 登录正在进行中");
      if (!this._registerProtocol()) {
        throw new Error("Zotero 回调协议不可用，请重启 Zotero 后重试");
      }
      const pending = {
        state: randomBase64Url(24),
        verifier: randomBase64Url(32),
        expiresAt: Date.now() + 180000,
        waiting: false
      };
      const callback = new Promise(resolve => { pending.resolveCallback = resolve; });
      pending.cancellation = new Promise((resolve, reject) => { pending.rejectCancellation = reject; });
      this.pendingOAuth = pending;
      pending.timer = setTimeout(() => {
        if (this.pendingOAuth === pending) this._cancelPendingOAuth("等待 OAuth 授权超时");
      }, 180000);
      try {
        const metadataUrl = new URL("/.well-known/oauth-authorization-server", OAUTH_ISSUER).toString();
        const metadataResult = await this._oauthStep(pending, this._requestJson("GET", metadataUrl));
        if (!metadataResult.json) throw new Error("OAuth 服务返回了无效配置");
        const metadata = metadataResult.json;
        const authorizationEndpoint = trustedEndpoint(metadata.authorization_endpoint, OAUTH_ISSUER, "/authorize");
        const registrationEndpoint = trustedEndpoint(metadata.registration_endpoint, OAUTH_ISSUER, "/register");
        const registeredResult = await this._oauthStep(pending, this._requestJson("POST", registrationEndpoint, {
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: JSON.stringify({
            client_name: "Zotero 360AI云盘",
            redirect_uris: [OAUTH_REDIRECT_URI],
            response_types: ["code"],
            grant_types: ["authorization_code"],
            token_endpoint_auth_method: "none"
          })
        }));
        const registered = registeredResult.json;
        if (!registered || typeof registered.client_id !== "string" || !registered.client_id) {
          throw new Error("OAuth 客户端注册失败");
        }
        pending.clientId = registered.client_id;
        const authorization = new URL(authorizationEndpoint);
        authorization.searchParams.set("client_id", pending.clientId);
        authorization.searchParams.set("redirect_uri", OAUTH_REDIRECT_URI);
        authorization.searchParams.set("response_type", "code");
        authorization.searchParams.set("login_surface", "desktop");
        authorization.searchParams.set("src", "zotero");
        authorization.searchParams.set("completion_mode", "page");
        authorization.searchParams.set("state", pending.state);
        authorization.searchParams.set("code_challenge", await this._oauthStep(pending, sha256Base64Url(pending.verifier)));
        authorization.searchParams.set("code_challenge_method", "S256");
        authorization.searchParams.set("scope", "cloud:read cloud:write");
        pending.waiting = true;
        Zotero.launchURL(authorization.toString());
        const params = await this._oauthStep(pending, callback);
        if (params.error) throw new Error("OAuth 授权被取消");
        if (!params.code) throw new Error("OAuth 回调缺少授权码");
        const exchangeResult = await this._oauthStep(pending, this._requestJson(
          "POST",
          trustedEndpoint(OAUTH_ISSUER + "/oauth/360/exchange", OAUTH_ISSUER, "/oauth/360/exchange"),
          {
            headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({
              grant_type: "authorization_code",
              client_id: pending.clientId,
              code: params.code,
              redirect_uri: OAUTH_REDIRECT_URI,
              code_verifier: pending.verifier
            }).toString()
          }
        ));
        const exchanged = exchangeResult.json;
        const oauthCode = exchanged && exchanged.oauth_code;
        if (!oauthCode) throw new Error("OAuth 授权已失效");
        const session = await this._oauthStep(pending, this._exchangeOAuthCode(oauthCode));
        const loginInfo = await this._oauthStep(pending, this._requestLoginInfo(session));
        const profile = await this._oauthStep(pending, this._requestUserProfile(session));
        Object.assign(session, {
          webdav_url: loginInfo.webdavUrl,
          username: loginInfo.username,
          mobile: loginInfo.mobile,
          max_file_bytes: loginInfo.maxFileBytes,
          profile
        });
        await this.saveSession(session);
        return this._identityFromSession(session);
      }
      finally {
        clearTimeout(pending.timer);
        if (this.pendingOAuth === pending) this.pendingOAuth = null;
        this._unregisterProtocol();
      }
    }

    _identityFromSession(session) {
      const profile = session.profile || null;
      return {
        webdavUrl: session.webdav_url || DEFAULT_WEBDAV_URL,
        username: session.username || (profile && profile.userName) || "",
        mobile: session.mobile || (profile && profile.mobile) || "",
        maxFileBytes: normalizeMaxFileBytes(session.max_file_bytes) ?? DEFAULT_MAX_UPLOAD_BYTES,
        accountName: (profile && profile.nickName) || session.username || "",
        profile,
        session
      };
    }

    async refreshIdentityWithSession(session) {
      if (!session || !session.access_token || !session.qid) {
        throw new Error("360AI云盘登录会话无效");
      }
      const working = Object.assign({}, session);
      const loginInfo = await this._requestLoginInfo(working);
      const profile = await this._requestUserProfile(working);
      Object.assign(working, {
        webdav_url: loginInfo.webdavUrl,
        username: loginInfo.username,
        mobile: loginInfo.mobile,
        max_file_bytes: loginInfo.maxFileBytes,
        profile: profile || working.profile || null
      });
      await this.saveSession(working);
      return this._identityFromSession(working);
    }

    async refreshIdentity() {
      const session = await this.loadSession();
      if (!session) throw new Error("360AI云盘未登录");
      return this.refreshIdentityWithSession(session);
    }

    stop() {
      this._cancelPendingOAuth("插件已卸载，OAuth 授权已取消");
      this._unregisterProtocol();
    }
  }

  return {
    Cloud360Auth,
    DEFAULT_WEBDAV_URL,
    DEFAULT_MAX_UPLOAD_BYTES,
    OAUTH_REDIRECT_URI,
    md5Hex,
    phpEncode,
    signParams,
    parseOAuthCallbackUri
  };
});
