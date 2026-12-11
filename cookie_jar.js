// RFC 6265-compliant per-session virtual cookie jar utilities.

export function isIpAddress(host) {
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(":");
}

export function domainMatches(requestHost, cookieDomain, hostOnly) {
  const host = requestHost.toLowerCase();
  const domain = cookieDomain.toLowerCase();
  if (hostOnly || isIpAddress(host)) {
    return host === domain;
  }
  return host === domain || host.endsWith("." + domain);
}

export function defaultCookiePath(pathname) {
  if (!pathname || !pathname.startsWith("/")) return "/";
  if (pathname === "/") return "/";
  const lastSlash = pathname.lastIndexOf("/");
  if (lastSlash <= 0) return "/";
  return pathname.slice(0, lastSlash);
}

export function pathMatches(requestPath, cookiePath) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return requestPath.charAt(cookiePath.length) === "/";
}

export function isSecureOrigin(urlObj) {
  if (urlObj.protocol === "https:") return true;
  const host = urlObj.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

export function parseSetCookie(rawHeader, requestUrlStr, fromDocument = false) {
  let urlObj;
  try {
    urlObj = new URL(requestUrlStr);
  } catch {
    return null;
  }
  if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") {
    return null;
  }

  const parts = rawHeader.split(";");
  const nameValuePart = parts.shift();
  if (!nameValuePart) return null;

  const eqIdx = nameValuePart.indexOf("=");
  if (eqIdx === -1) return null;

  const name = nameValuePart.slice(0, eqIdx).trim();
  const value = nameValuePart.slice(eqIdx + 1).trim();
  if (!name) return null;

  const requestHost = urlObj.hostname.toLowerCase();
  let domain = requestHost;
  let hostOnly = true;
  let path = defaultCookiePath(urlObj.pathname);
  let expiresAt = null;
  let hasMaxAge = false;
  let secure = false;
  let httpOnly = false;
  let sameSite = "lax";

  for (const attr of parts) {
    const trimmed = attr.trim();
    if (!trimmed) continue;
    const attrEq = trimmed.indexOf("=");
    const attrName = (attrEq === -1 ? trimmed : trimmed.slice(0, attrEq)).trim().toLowerCase();
    const attrVal = attrEq === -1 ? "" : trimmed.slice(attrEq + 1).trim();

    if (attrName === "expires") {
      if (!hasMaxAge) {
        const parsed = Date.parse(attrVal);
        if (!Number.isNaN(parsed)) {
          expiresAt = parsed;
        }
      }
    } else if (attrName === "max-age") {
      if (/^-?\d+$/.test(attrVal)) {
        hasMaxAge = true;
        const seconds = Number.parseInt(attrVal, 10);
        expiresAt = seconds <= 0 ? 0 : Date.now() + seconds * 1000;
      }
    } else if (attrName === "domain") {
      const cleaned = attrVal.replace(/^\.+/, "").toLowerCase();
      if (cleaned) {
        // Reject domain attributes that the request host does not match.
        if (!domainMatches(requestHost, cleaned, false)) {
          return null;
        }
        domain = cleaned;
        hostOnly = isIpAddress(requestHost);
      }
    } else if (attrName === "path") {
      if (attrVal.startsWith("/")) {
        path = attrVal;
      }
    } else if (attrName === "secure") {
      secure = true;
    } else if (attrName === "httponly") {
      if (!fromDocument) {
        httpOnly = true;
      }
    } else if (attrName === "samesite") {
      const lower = attrVal.toLowerCase();
      if (lower === "strict" || lower === "lax" || lower === "none") {
        sameSite = lower;
      }
    }
  }

  // RFC cookie prefixes
  if (name.startsWith("__Secure-") && (!secure || !isSecureOrigin(urlObj))) {
    return null;
  }
  if (name.startsWith("__Host-") && (!secure || !hostOnly || path !== "/" || !isSecureOrigin(urlObj))) {
    return null;
  }
  if (fromDocument && httpOnly) {
    return null;
  }

  return {
    name,
    value,
    domain,
    hostOnly,
    path,
    expiresAt,
    secure,
    httpOnly,
    sameSite,
    createdAt: Date.now()
  };
}

export function pruneExpiredCookies(cookies) {
  const now = Date.now();
  return cookies.filter((c) => c.expiresAt === null || c.expiresAt > now);
}

export function upsertCookie(cookies, cookie) {
  if (!cookie) return cookies;
  const now = Date.now();
  let createdAt = cookie.createdAt || now;
  const filtered = [];

  for (const existing of cookies) {
    if (existing.expiresAt !== null && existing.expiresAt <= now) {
      continue;
    }
    if (
      existing.name === cookie.name &&
      existing.domain === cookie.domain &&
      existing.path === cookie.path
    ) {
      createdAt = existing.createdAt || createdAt;
      continue;
    }
    filtered.push(existing);
  }

  if (cookie.expiresAt === null || cookie.expiresAt > now) {
    filtered.push({ ...cookie, createdAt });
  }
  return filtered;
}

export function getMatchingCookies(cookies, urlStr, { includeHttpOnly = true } = {}) {
  let urlObj;
  try {
    urlObj = new URL(urlStr);
  } catch {
    return [];
  }
  if (urlObj.protocol !== "http:" && urlObj.protocol !== "https:") {
    return [];
  }

  const now = Date.now();
  const host = urlObj.hostname.toLowerCase();
  const reqPath = urlObj.pathname || "/";
  const secureCtx = isSecureOrigin(urlObj);

  const matched = cookies.filter((c) => {
    if (c.expiresAt !== null && c.expiresAt <= now) return false;
    if (!includeHttpOnly && c.httpOnly) return false;
    if (c.secure && !secureCtx) return false;
    if (!domainMatches(host, c.domain, c.hostOnly)) return false;
    if (!pathMatches(reqPath, c.path)) return false;
    return true;
  });

  matched.sort((a, b) => {
    if (b.path.length !== a.path.length) {
      return b.path.length - a.path.length;
    }
    return (a.createdAt || 0) - (b.createdAt || 0);
  });

  return matched;
}

export function formatCookieHeader(cookies, urlStr, options) {
  const matched = getMatchingCookies(cookies, urlStr, options);
  return matched.map((c) => `${c.name}=${c.value}`).join("; ");
}
