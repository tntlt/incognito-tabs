// Generates the MAIN-world bootstrap script injected via CDP Page.addScriptToEvaluateOnNewDocument.
// Isolates document.cookie, localStorage, sessionStorage, IndexedDB, CacheStorage, BroadcastChannel,
// and disables ServiceWorker registration per tab session.

export function buildPageIsolationScript(initialState) {
  const serialized = JSON.stringify(initialState);
  return `(() => {
  if (globalThis.__incogTabInitialized) return;
  Object.defineProperty(globalThis, "__incogTabInitialized", { value: true, configurable: false });

  const STATE = ${serialized};
  const SESSION_ID = STATE.sessionId;
  const PREFIX = "__incog_" + SESSION_ID + "__:";
  const BRIDGE_NAME = "__incogTabSync";

  let cookies = Array.isArray(STATE.cookies) ? STATE.cookies.slice() : [];
  const localMap = new Map(Object.entries((STATE.localStorage && STATE.localStorage[location.origin]) || {}));
  const sessionMap = new Map(Object.entries((STATE.sessionStorage && STATE.sessionStorage[location.origin]) || {}));

  function sendBridge(payload) {
    try {
      const fn = globalThis[BRIDGE_NAME];
      if (typeof fn === "function") {
        fn(JSON.stringify(payload));
      }
    } catch {}
  }

  // --- Cookie matching & parsing helpers ---
  function isIp(host) {
    return /^\\d{1,3}(\\.\\d{1,3}){3}$/.test(host) || host.includes(":");
  }

  function domainMatches(reqHost, cookieDomain, hostOnly) {
    const h = reqHost.toLowerCase();
    const d = cookieDomain.toLowerCase();
    if (hostOnly || isIp(h)) return h === d;
    return h === d || h.endsWith("." + d);
  }

  function defaultPath(pathname) {
    if (!pathname || !pathname.startsWith("/")) return "/";
    if (pathname === "/") return "/";
    const idx = pathname.lastIndexOf("/");
    return idx <= 0 ? "/" : pathname.slice(0, idx);
  }

  function pathMatches(reqPath, cookiePath) {
    if (reqPath === cookiePath) return true;
    if (!reqPath.startsWith(cookiePath)) return false;
    if (cookiePath.endsWith("/")) return true;
    return reqPath.charAt(cookiePath.length) === "/";
  }

  function isSecureCtx() {
    if (location.protocol === "https:") return true;
    const h = location.hostname.toLowerCase();
    return h === "localhost" || h === "127.0.0.1" || h === "[::1]";
  }

  function getDocumentCookie() {
    if (location.protocol !== "http:" && location.protocol !== "https:") return "";
    const now = Date.now();
    const host = location.hostname.toLowerCase();
    const reqPath = location.pathname || "/";
    const sec = isSecureCtx();
    const matched = cookies.filter((c) => {
      if (c.httpOnly) return false;
      if (c.expiresAt !== null && c.expiresAt <= now) return false;
      if (c.secure && !sec) return false;
      if (!domainMatches(host, c.domain, c.hostOnly)) return false;
      if (!pathMatches(reqPath, c.path)) return false;
      return true;
    });
    matched.sort((a, b) => {
      if (b.path.length !== a.path.length) return b.path.length - a.path.length;
      return (a.createdAt || 0) - (b.createdAt || 0);
    });
    return matched.map((c) => c.name + "=" + c.value).join("; ");
  }

  function parseAndApplyDocumentCookie(raw) {
    if (typeof raw !== "string") raw = String(raw);
    if (location.protocol !== "http:" && location.protocol !== "https:") return;
    const parts = raw.split(";");
    const nv = parts.shift();
    if (!nv) return;
    const eqIdx = nv.indexOf("=");
    if (eqIdx === -1) return;
    const name = nv.slice(0, eqIdx).trim();
    const value = nv.slice(eqIdx + 1).trim();
    if (!name) return;

    const reqHost = location.hostname.toLowerCase();
    let domain = reqHost;
    let hostOnly = true;
    let path = defaultPath(location.pathname);
    let expiresAt = null;
    let hasMaxAge = false;
    let secure = false;

    for (const attr of parts) {
      const t = attr.trim();
      if (!t) continue;
      const ae = t.indexOf("=");
      const an = (ae === -1 ? t : t.slice(0, ae)).trim().toLowerCase();
      const av = ae === -1 ? "" : t.slice(ae + 1).trim();
      if (an === "expires" && !hasMaxAge) {
        const parsed = Date.parse(av);
        if (!Number.isNaN(parsed)) expiresAt = parsed;
      } else if (an === "max-age" && /^-?\\d+$/.test(av)) {
        hasMaxAge = true;
        const s = Number.parseInt(av, 10);
        expiresAt = s <= 0 ? 0 : Date.now() + s * 1000;
      } else if (an === "domain") {
        const cleaned = av.replace(/^\\.+/, "").toLowerCase();
        if (cleaned) {
          if (!domainMatches(reqHost, cleaned, false)) return;
          domain = cleaned;
          hostOnly = isIp(reqHost);
        }
      } else if (an === "path" && av.startsWith("/")) {
        path = av;
      } else if (an === "secure") {
        secure = true;
      } else if (an === "httponly") {
        return; // JS cannot set HttpOnly cookies
      }
    }

    if (name.startsWith("__Secure-") && (!secure || !isSecureCtx())) return;
    if (name.startsWith("__Host-") && (!secure || !hostOnly || path !== "/" || !isSecureCtx())) return;

    const now = Date.now();
    let createdAt = now;
    const next = [];
    for (const c of cookies) {
      if (c.expiresAt !== null && c.expiresAt <= now) continue;
      if (c.name === name && c.domain === domain && c.path === path) {
        createdAt = c.createdAt || createdAt;
        continue;
      }
      next.push(c);
    }
    if (expiresAt === null || expiresAt > now) {
      next.push({ name, value, domain, hostOnly, path, expiresAt, secure, httpOnly: false, createdAt });
    }
    cookies = next;
    sendBridge({ type: "setCookie", url: location.href, raw });
  }

  Object.defineProperty(globalThis, "__incogTabApplyCookies", {
    value: (updatedCookies) => {
      if (Array.isArray(updatedCookies)) {
        cookies = updatedCookies;
      }
    },
    configurable: false,
    enumerable: false,
    writable: false
  });

  try {
    Object.defineProperty(Document.prototype, "cookie", {
      configurable: true,
      enumerable: true,
      get: getDocumentCookie,
      set: parseAndApplyDocumentCookie
    });
  } catch {}
  try {
    Object.defineProperty(document, "cookie", {
      configurable: true,
      enumerable: true,
      get: getDocumentCookie,
      set: parseAndApplyDocumentCookie
    });
  } catch {}

  // --- Virtual Storage Proxy (localStorage & sessionStorage) ---
  function createStorageProxy(map, kind) {
    const origin = location.origin;
    const reserved = new Set(["getItem", "setItem", "removeItem", "clear", "key", "length"]);
    const target = Object.create(Storage.prototype);

    const methods = {
      getItem(k) {
        k = String(k);
        return map.has(k) ? map.get(k) : null;
      },
      setItem(k, v) {
        k = String(k);
        v = String(v);
        map.set(k, v);
        sendBridge({ type: "storage", kind, origin, op: "set", key: k, value: v });
      },
      removeItem(k) {
        k = String(k);
        map.delete(k);
        sendBridge({ type: "storage", kind, origin, op: "remove", key: k });
      },
      clear() {
        map.clear();
        sendBridge({ type: "storage", kind, origin, op: "clear" });
      },
      key(index) {
        const idx = Number(index);
        if (!Number.isFinite(idx) || idx < 0) return null;
        const keys = Array.from(map.keys());
        return idx < keys.length ? keys[idx] : null;
      }
    };

    return new Proxy(target, {
      get(_, prop) {
        if (prop === "length") return map.size;
        if (typeof prop === "string" && Object.prototype.hasOwnProperty.call(methods, prop)) {
          return methods[prop];
        }
        if (typeof prop === "symbol") return undefined;
        const key = String(prop);
        return map.has(key) ? map.get(key) : undefined;
      },
      set(_, prop, value) {
        const key = String(prop);
        if (reserved.has(key)) return false;
        methods.setItem(key, value);
        return true;
      },
      deleteProperty(_, prop) {
        const key = String(prop);
        if (reserved.has(key)) return false;
        methods.removeItem(key);
        return true;
      },
      has(_, prop) {
        const key = String(prop);
        return reserved.has(key) || map.has(key);
      },
      ownKeys() {
        return Array.from(map.keys());
      },
      getOwnPropertyDescriptor(_, prop) {
        const key = String(prop);
        if (map.has(key)) {
          return {
            configurable: true,
            enumerable: true,
            writable: true,
            value: map.get(key)
          };
        }
        return undefined;
      }
    });
  }

  const virtualLocal = createStorageProxy(localMap, "local");
  const virtualSession = createStorageProxy(sessionMap, "session");

  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      enumerable: true,
      get: () => virtualLocal
    });
  } catch {}
  try {
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      enumerable: true,
      get: () => virtualSession
    });
  } catch {}

  // --- IndexedDB isolation ---
  if (typeof IDBFactory !== "undefined" && IDBFactory.prototype) {
    const origOpen = IDBFactory.prototype.open;
    const origDelete = IDBFactory.prototype.deleteDatabase;
    const origDatabases = IDBFactory.prototype.databases;

    IDBFactory.prototype.open = function(name, version) {
      const prefixed = PREFIX + String(name);
      return arguments.length >= 2 ? origOpen.call(this, prefixed, version) : origOpen.call(this, prefixed);
    };
    IDBFactory.prototype.deleteDatabase = function(name) {
      return origDelete.call(this, PREFIX + String(name));
    };
    if (typeof origDatabases === "function") {
      IDBFactory.prototype.databases = async function() {
        const list = await origDatabases.call(this);
        return list
          .filter((db) => typeof db.name === "string" && db.name.startsWith(PREFIX))
          .map((db) => ({ ...db, name: db.name.slice(PREFIX.length) }));
      };
    }
  }

  // --- CacheStorage isolation ---
  if (typeof CacheStorage !== "undefined" && CacheStorage.prototype) {
    const origCacheOpen = CacheStorage.prototype.open;
    const origCacheHas = CacheStorage.prototype.has;
    const origCacheDelete = CacheStorage.prototype.delete;
    const origCacheKeys = CacheStorage.prototype.keys;
    const origCacheMatch = CacheStorage.prototype.match;

    CacheStorage.prototype.open = function(name) {
      return origCacheOpen.call(this, PREFIX + String(name));
    };
    CacheStorage.prototype.has = function(name) {
      return origCacheHas.call(this, PREFIX + String(name));
    };
    CacheStorage.prototype.delete = function(name) {
      return origCacheDelete.call(this, PREFIX + String(name));
    };
    CacheStorage.prototype.keys = async function() {
      const all = await origCacheKeys.call(this);
      return all.filter((k) => k.startsWith(PREFIX)).map((k) => k.slice(PREFIX.length));
    };
    CacheStorage.prototype.match = async function(request, options) {
      if (options && options.cacheName) {
        return origCacheMatch.call(this, request, { ...options, cacheName: PREFIX + String(options.cacheName) });
      }
      const all = await origCacheKeys.call(this);
      for (const fullName of all) {
        if (!fullName.startsWith(PREFIX)) continue;
        const res = await origCacheMatch.call(this, request, { ...(options || {}), cacheName: fullName });
        if (res !== undefined) return res;
      }
      return undefined;
    };
  }

  // --- BroadcastChannel isolation ---
  if (typeof globalThis.BroadcastChannel === "function") {
    const NativeBC = globalThis.BroadcastChannel;
    class IsolatedBroadcastChannel extends NativeBC {
      constructor(name) {
        super(PREFIX + String(name));
        Object.defineProperty(this, "_logicalName", { value: String(name), enumerable: false });
      }
      get name() {
        return this._logicalName;
      }
    }
    globalThis.BroadcastChannel = IsolatedBroadcastChannel;
  }

  // --- ServiceWorker isolation (disable registration like Incognito) ---
  if (typeof ServiceWorkerContainer !== "undefined" && ServiceWorkerContainer.prototype) {
    ServiceWorkerContainer.prototype.register = function() {
      return Promise.reject(new DOMException("Service workers are disabled in isolated tabs.", "SecurityError"));
    };
    ServiceWorkerContainer.prototype.getRegistration = async function() {
      return undefined;
    };
    ServiceWorkerContainer.prototype.getRegistrations = async function() {
      return [];
    };
  }
})();`;
}
