(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.Util = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  class ZmsError extends Error {
    constructor(message, code, details) {
      super(message);
      this.name = "ZmsError";
      this.code = code || "ERR_ZMS";
      this.details = details;
    }
  }

  class HttpError extends ZmsError {
    constructor(status, message, code, details) {
      super(message || `HTTP ${status}`, code || "ERR_HTTP", details);
      this.name = "HttpError";
      this.status = status;
    }
  }

  class PreconditionFailedError extends HttpError {
    constructor(message) {
      super(412, message || "Remote object changed concurrently", "ERR_PRECONDITION_FAILED");
      this.name = "PreconditionFailedError";
    }
  }

  class ConditionalUnsupportedError extends HttpError {
    constructor(message) {
      super(400, message || "Conditional write not supported by remote", "ERR_CONDITIONAL_UNSUPPORTED");
      this.name = "ConditionalUnsupportedError";
    }
  }

  class AbortSyncError extends ZmsError {
    constructor(message) {
      super(message || "Sync aborted by user", "ERR_ABORTED");
      this.name = "AbortSyncError";
    }
  }

  function canonicalize(value) {
    if (value === undefined) {
      return null;
    }
    if (value === null || typeof value !== "object") {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map(canonicalize);
    }
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) {
        out[key] = canonicalize(value[key]);
      }
    }
    return out;
  }

  function canonicalJSON(value) {
    return JSON.stringify(canonicalize(value));
  }

  function utf8Encode(value) {
    if (value instanceof Uint8Array) {
      return value;
    }
    return new TextEncoder().encode(String(value));
  }

  function utf8Decode(bytes) {
    return new TextDecoder().decode(bytes);
  }

  function bytesToHex(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i].toString(16).padStart(2, "0");
    }
    return out;
  }

  function hexToBytes(hex) {
    const bytes = new Uint8Array(hex.length / 2);
    for (let i = 0; i < bytes.length; i++) {
      bytes[i] = parseInt(hex.substr(i * 2, 2), 16);
    }
    return bytes;
  }

  async function sha256Hex(data) {
    const bytes = typeof data === "string" ? utf8Encode(data) : data;
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    return bytesToHex(new Uint8Array(digest));
  }

  async function hmacSha256(keyBytes, data) {
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const payload = typeof data === "string" ? utf8Encode(data) : data;
    const sig = await crypto.subtle.sign("HMAC", key, payload);
    return new Uint8Array(sig);
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
    }
    if (typeof btoa === "function") {
      return btoa(binary);
    }
    return Buffer.from(bytes).toString("base64");
  }

  function utf8ToBase64(text) {
    return bytesToBase64(utf8Encode(text));
  }

  function randomUUID() {
    if (crypto && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytesToHex(bytes);
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function normalizeEtag(etag) {
    if (!etag) {
      return null;
    }
    let value = String(etag).trim();
    if (value.startsWith("W/")) {
      value = value.slice(2);
    }
    return value.replace(/^"|"$/g, "");
  }

  function decodeXmlEntities(text) {
    return String(text)
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  }

  function nowIso() {
    return new Date().toISOString();
  }

  function formatLocalTimestamp(iso) {
    if (!iso) return "";
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return String(iso);
    const pad = value => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
      + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  }

  function maxIso(a, b) {
    if (!a) return b || null;
    if (!b) return a;
    return a >= b ? a : b;
  }

  function delay(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
  }

  function encodePathSegments(path) {
    return String(path)
      .split("/")
      .filter((segment, index, arr) => segment !== "" || index === 0)
      .map(segment => encodeURIComponent(segment))
      .join("/");
  }

  function isNotFound(error) {
    return error && (error.status === 404 || error.code === "ERR_NOT_FOUND");
  }

  return {
    ZmsError,
    HttpError,
    PreconditionFailedError,
    ConditionalUnsupportedError,
    AbortSyncError,
    canonicalize,
    canonicalJSON,
    utf8Encode,
    utf8Decode,
    bytesToHex,
    hexToBytes,
    sha256Hex,
    hmacSha256,
    bytesToBase64,
    utf8ToBase64,
    randomUUID,
    normalizeEtag,
    decodeXmlEntities,
    nowIso,
    formatLocalTimestamp,
    maxIso,
    delay,
    encodePathSegments,
    isNotFound
  };
});
