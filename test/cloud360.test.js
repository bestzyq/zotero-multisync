"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const Util = require("../addon/content/lib/util.js");
const Cloud360 = require("../addon/content/lib/cloud360.js");

test("360 md5Hex and signParams match standard MD5", () => {
  for (const text of ["", "abc", "中文测试", "method=Webdav.getLoginInfo&qid=1&access_token=x"]) {
    const expected = crypto.createHash("md5").update(text, "utf8").digest("hex");
    assert.equal(Cloud360.md5Hex(text), expected);
  }
  const params = { method: "User.getUserDetail", access_token: "tok", qid: "123" };
  const keys = Object.keys(params).sort();
  const raw = keys.map(k => `${k}=${Cloud360.phpEncode(params[k])}`).join("&")
    + "e7b24b112a44fdd9ee93bdf998c6ca0e";
  assert.equal(
    Cloud360.signParams(params),
    crypto.createHash("md5").update(raw, "utf8").digest("hex")
  );
});

test("360 OAuth callback URI parsing", () => {
  const params = Cloud360.parseOAuthCallbackUri("zotero://yunpan-sync/?code=abc&state=xyz");
  assert.deepEqual({ code: params.code, state: params.state }, { code: "abc", state: "xyz" });
  assert.equal(Cloud360.parseOAuthCallbackUri("zotero://other/?code=abc"), null);
  assert.equal(Cloud360.parseOAuthCallbackUri("https://yunpan-sync/?code=abc"), null);
});

test("360 refreshIdentityWithSession fetches login info and profile", async () => {
  const requests = [];
  const saved = [];
  const fakeHttp = {
    async request(options) {
      requests.push(options);
      const url = new URL(options.url);
      const method = url.searchParams.get("method");
      if (method === "Oauth.getAccessTokenByOauthCode") {
        return jsonResponse({ errno: 0, data: { access_token: "new-token", qid: "189", access_token_expire: 3600 } });
      }
      if (method === "Webdav.getLoginInfo") {
        return jsonResponse({
          errno: 0,
          data: {
            webdav_url: "https://openapi.eyun.360.cn/dav",
            username: "360-user",
            mobile: "151*****000",
            login_identity: "username",
            max_file_bytes: 314572800
          }
        });
      }
      if (method === "User.getUserDetail") {
        assert.ok(url.searchParams.get("sign"));
        return jsonResponse({
          errno: 0,
          data: { userName: "360-user", nickName: "nick", mobile: "151*****000", is_vip: true, vip_desc: "会员", used_size: 1, total_size: 2 }
        });
      }
      throw new Error("unexpected method " + method);
    }
  };
  function jsonResponse(obj) {
    return {
      status: 200,
      headers: { get: () => null },
      async text() { return JSON.stringify(obj); }
    };
  }
  const auth = new Cloud360.Cloud360Auth({
    http: fakeHttp,
    saveSession: async (session) => saved.push(session)
  });
  const identity = await auth.refreshIdentityWithSession({
    access_token: "old-token",
    qid: "189",
    oauth_code: "code-1",
    expires_at: Date.now() - 1000
  });
  assert.equal(identity.webdavUrl, "https://openapi.eyun.360.cn/dav");
  assert.equal(identity.username, "360-user");
  assert.equal(identity.maxFileBytes, 314572800);
  assert.equal(identity.profile.nickName, "nick");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].access_token, "new-token");
  assert.equal(saved[0].webdav_url, "https://openapi.eyun.360.cn/dav");
  assert.ok(requests.some(r => r.url.includes("Oauth.getAccessTokenByOauthCode")));
});
