(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./util.js"));
  } else {
    root.ZMS = root.ZMS || {};
    root.ZMS.Http = factory(root.ZMS.Util);
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function (Util) {
  "use strict";

  function hasZoteroHttp() {
    try {
      return typeof Zotero !== "undefined"
        && Zotero.HTTP
        && typeof Zotero.HTTP.request === "function";
    }
    catch (e) {
      return false;
    }
  }

  function isArrayBufferLike(value) {
    if (!value) return false;
    if (value instanceof ArrayBuffer) return true;
    // XHR responses inside the plugin sandbox can come from another realm, where
    // instanceof ArrayBuffer is false.
    return Object.prototype.toString.call(value) === "[object ArrayBuffer]";
  }

  function isArrayBufferViewLike(value) {
    if (!value) return false;
    if (ArrayBuffer.isView(value)) return true;
    return /^\[object (?:Uint8Array|Int8Array|Uint16Array|Int16Array|Uint32Array|Int32Array|Float32Array|Float64Array|Uint8ClampedArray|BigInt64Array|BigUint64Array)\]$/
      .test(Object.prototype.toString.call(value));
  }

  function bytesFromBufferLike(value) {
    if (isArrayBufferLike(value)) {
      return new Uint8Array(value);
    }
    if (isArrayBufferViewLike(value)) {
      return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
    }
    return null;
  }

  function toArrayBuffer(data) {
    if (isArrayBufferLike(data)) {
      return data;
    }
    if (isArrayBufferViewLike(data)) {
      return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
    }
    if (typeof data === "string") {
      return Util.utf8Encode(data).buffer;
    }
    return data;
  }

  function wrapXhr(xhr, binary) {
    const isBinary = !!binary || xhr.responseType === "arraybuffer";

    const getBytes = () => {
      if (isBinary) {
        const resp = xhr.response;
        const fromBuffer = bytesFromBufferLike(resp);
        if (fromBuffer) {
          return fromBuffer;
        }
        if (typeof resp === "string") {
          return Util.utf8Encode(resp);
        }
        return new Uint8Array(0);
      }
      return Util.utf8Encode(xhr.responseText || "");
    };

    return {
      status: xhr.status,
      headers: {
        get(name) {
          try {
            return xhr.getResponseHeader(name);
          }
          catch (e) {
            return null;
          }
        }
      },
      async arrayBuffer() {
        const bytes = getBytes();
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      },
      async text() {
        if (isBinary) {
          return Util.utf8Decode(getBytes());
        }
        return xhr.responseText || "";
      }
    };
  }

  /**
   * HTTP request helper:
   * - Inside Zotero, uses Zotero.HTTP.request so requests go through Zotero's own network
   *   stack (including its User-Agent handling and auth/redirect behavior).
   * - In Node tests, falls back to fetch().
   *
   * Returns a Response-like object: { status, headers.get(name), arrayBuffer(), text() }.
   */
  async function request(options) {
    const method = options.method || "GET";
    const headers = Object.assign({}, options.headers || {});
    const timeoutMs = options.timeoutMs || 120000;

    if (hasZoteroHttp()) {
      const xhrOptions = {
        headers,
        successCodes: false,
        timeout: timeoutMs,
        errorDelayMax: 0
      };
      if (options.body !== undefined && options.body !== null) {
        xhrOptions.body = typeof options.body === "string"
          ? options.body
          : toArrayBuffer(options.body);
      }
      if (options.binary) {
        xhrOptions.responseType = "arraybuffer";
      }

      let xhr;
      try {
        xhr = await Zotero.HTTP.request(method, options.url, xhrOptions);
      }
      catch (e) {
        const error = new Util.ZmsError(
          `请求失败（${method} ${options.url}）：${e.message || e}`,
          "ERR_NETWORK"
        );
        error.cause = e;
        throw error;
      }
      if (!xhr || !xhr.status) {
        const error = new Util.ZmsError(
          `请求失败（${method} ${options.url}）：网络错误`,
          "ERR_NETWORK"
        );
        throw error;
      }
      return wrapXhr(xhr, !!options.binary);
    }

    const init = {
      method,
      headers
    };
    if (options.body !== undefined && options.body !== null) {
      init.body = options.body;
    }
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
      init.signal = AbortSignal.timeout(timeoutMs);
    }
    let response;
    try {
      response = await fetch(options.url, init);
    }
    catch (e) {
      const error = new Util.ZmsError(
        `请求失败（${method} ${options.url}）：${e.message}`,
        "ERR_NETWORK"
      );
      error.cause = e;
      throw error;
    }
    return response;
  }

  return { request, hasZoteroHttp };
});
