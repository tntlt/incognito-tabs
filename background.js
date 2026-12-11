import {
  parseSetCookie,
  upsertCookie,
  formatCookieHeader,
  pruneExpiredCookies
} from "./cookie_jar.js";
import { buildPageIsolationScript } from "./page_isolation.js";

const SESSION_THEMES = [
  { name: "blue",   hex: "#3b82f6" },
  { name: "green",  hex: "#10b981" },
  { name: "yellow", hex: "#eab308" },
  { name: "pink",   hex: "#ec4899" },
  { name: "cyan",   hex: "#06b6d4" },
  { name: "purple", hex: "#8b5cf6" },
  { name: "red",    hex: "#ef4444" },
  { name: "orange", hex: "#f97316" }
];

const DEFAULT_SETTINGS = {
  incognitoOnly: true,
  autoIsolateNewTabs: true,
  inheritPopups: false
};

function isTabScopeAllowed(tab) {
  if (!tab) return false;
  if (settings.incognitoOnly) return Boolean(tab.incognito);
  return true;
}

// In-memory state hydrated from chrome.storage.session / local on SW startup.
let state = {
  sessions: {},      // sessionId -> { id, label, color, createdAt, cookies: [], localStorage: {}, sessionStorage: {} }
  tabToSession: {},  // String(tabId) -> sessionId
  nextSessionNum: 1
};
let settings = { ...DEFAULT_SETTINGS };

// Ephemeral per-SW-lifetime maps
const attachedTabs = new Set();        // tabId
const tabScriptIds = new Map();        // tabId -> script identifier from Page.addScriptToEvaluateOnNewDocument
const attachingTabs = new Map();       // tabId -> Promise
const networkUrls = new Map();         // `${tabId}:${networkId}` -> url
const extraInfoWaiters = new Map();    // `${tabId}:${networkId}` -> resolve()

let initPromise = null;

async function ensureInitialized() {
  if (!initPromise) {
    initPromise = (async () => {
      const [sessionData, localData] = await Promise.all([
        chrome.storage.session.get(["incogState"]),
        chrome.storage.local.get(["incogSettings"])
      ]);
      if (sessionData && sessionData.incogState) {
        state = {
          sessions: sessionData.incogState.sessions || {},
          tabToSession: sessionData.incogState.tabToSession || {},
          nextSessionNum: sessionData.incogState.nextSessionNum || 1
        };
      }
      if (localData && localData.incogSettings) {
        settings = { ...DEFAULT_SETTINGS, ...localData.incogSettings };
      }

      // Clean up stale tab mappings for tabs that no longer exist
      const existingTabs = await chrome.tabs.query({});
      const existingIds = new Set(existingTabs.map((t) => String(t.id)));
      let dirty = false;
      for (const tid of Object.keys(state.tabToSession)) {
        if (!existingIds.has(tid)) {
          delete state.tabToSession[tid];
          dirty = true;
        }
      }
      if (dirty) {
        cleanupOrphanedSessions();
        await saveState();
      }

      // Re-attach debugger and visuals to any mapped tabs if SW restarted
      for (const tidStr of Object.keys(state.tabToSession)) {
        const tid = Number(tidStr);
        const sessionId = state.tabToSession[tidStr];
        const sess = state.sessions[sessionId];
        if (sess) {
          const tab = existingTabs.find((t) => t.id === tid);
          await applyTabVisuals(tid, sess, tab?.windowId);
          if (!attachedTabs.has(tid)) {
            if (tab && isAttachableUrl(tab.url || tab.pendingUrl || "")) {
              attachTabDebugger(tid, sessionId).catch(() => {});
            }
          }
        }
      }

      // Auto-isolate any already-open unmapped Incognito tabs on startup/reload
      if (settings.incognitoOnly && settings.autoIsolateNewTabs) {
        for (const tab of existingTabs) {
          if (tab.incognito && !state.tabToSession[String(tab.id)]) {
            const session = createSessionObject();
            state.tabToSession[String(tab.id)] = session.id;
            await saveState();
            await applyTabVisuals(tab.id, session, tab.windowId);
            await setDnrStripRuleForTab(tab.id, true);
            const curUrl = tab.url || tab.pendingUrl || "";
            if (curUrl === "chrome://newtab/") {
              await chrome.tabs.update(tab.id, { url: "about:blank" }).catch(() => {});
            } else if (isAttachableUrl(curUrl)) {
              await attachTabDebugger(tab.id, session.id).catch(() => {});
            }
          }
        }
      }
    })();
  }
  return initPromise;
}

let saveTimer = null;
async function saveState() {
  await chrome.storage.session.set({ incogState: state });
}

function scheduleSaveState() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveState().catch(() => {});
  }, 150);
}

function cleanupOrphanedSessions() {
  const activeSessionIds = new Set(Object.values(state.tabToSession));
  for (const sid of Object.keys(state.sessions)) {
    if (!activeSessionIds.has(sid)) {
      delete state.sessions[sid];
    }
  }
  if (activeSessionIds.size === 0) {
    state.nextSessionNum = 1;
  }
}

function isAttachableUrl(url) {
  if (!url) return true;
  if (
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("devtools://") ||
    url.startsWith("edge://") ||
    url.startsWith("view-source:")
  ) {
    return false;
  }
  return true;
}

function createSessionObject() {
  const num = state.nextSessionNum++;
  const id = `s_${num}_${Math.random().toString(36).slice(2, 8)}`;
  const label = `S${num}`;
  const theme = SESSION_THEMES[(num - 1) % SESSION_THEMES.length];
  const session = {
    id,
    label,
    color: theme.hex,
    groupColor: theme.name,
    createdAt: Date.now(),
    cookies: [],
    localStorage: {},
    sessionStorage: {}
  };
  state.sessions[id] = session;
  return session;
}

async function updateBadge(tabId, session) {
  try {
    if (!session) {
      await chrome.action.setBadgeText({ text: "", tabId });
      return;
    }
    await chrome.action.setBadgeText({ text: session.label, tabId });
    await chrome.action.setBadgeBackgroundColor({ color: session.color, tabId });
    await chrome.action.setBadgeTextColor({ color: "#ffffff", tabId });
  } catch {
    // Tab might be closing
  }
}

async function syncTabGroup(tabId, session, windowId = null) {
  try {
    if (!session) {
      await chrome.tabs.ungroup(tabId).catch(() => {});
      return;
    }
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) return;
    const targetWindowId = windowId ?? tab.windowId;
    const groupColor = session.groupColor || "blue";

    const winTabs = await chrome.tabs.query({ windowId: targetWindowId }).catch(() => []);

    // If tab is already in a group, only reuse it if no other tab in that group has a different session
    if (tab.groupId && tab.groupId !== -1) {
      const conflict = winTabs.some(
        (wt) => wt.id !== tabId && wt.groupId === tab.groupId && state.tabToSession[String(wt.id)] !== session.id
      );
      if (!conflict) {
        const grp = await chrome.tabGroups.get(tab.groupId).catch(() => null);
        if (grp && grp.title === session.label && grp.color === groupColor) {
          return;
        }
        await chrome.tabGroups.update(tab.groupId, { title: session.label, color: groupColor }).catch(() => {});
        return;
      }
    }

    // Reuse an existing group in the same window if another tab shares this sessionId
    let existingGroupId = null;
    for (const wt of winTabs) {
      if (wt.id !== tabId && state.tabToSession[String(wt.id)] === session.id && wt.groupId && wt.groupId !== -1) {
        existingGroupId = wt.groupId;
        break;
      }
    }

    const groupId = existingGroupId
      ? await chrome.tabs.group({ tabIds: [tabId], groupId: existingGroupId })
      : await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId: targetWindowId } });

    await chrome.tabGroups.update(groupId, {
      title: session.label,
      color: groupColor
    }).catch(() => {});
  } catch {
    // Tab might be closing or ungrouped briefly during window creation
  }
}

async function applyTabVisuals(tabId, session, windowId = null) {
  await Promise.all([
    updateBadge(tabId, session),
    syncTabGroup(tabId, session, windowId)
  ]);
}

function buildSnapshotForSession(session) {
  return {
    sessionId: session.id,
    cookies: pruneExpiredCookies(session.cookies).filter((c) => !c.httpOnly),
    localStorage: session.localStorage || {},
    sessionStorage: session.sessionStorage || {}
  };
}

async function sendCdp(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

const tabRefreshChains = new Map();    // tabId -> Promise

async function refreshTabBootstrapScript(tabId, session) {
  const prev = tabRefreshChains.get(tabId) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      if (!attachedTabs.has(tabId)) return;
      const sid = state.tabToSession[String(tabId)];
      const latestSession = (sid && state.sessions[sid]) || session;
      if (!latestSession) return;

      const oldId = tabScriptIds.get(tabId);
      if (oldId) {
        tabScriptIds.delete(tabId);
        await sendCdp(tabId, "Page.removeScriptToEvaluateOnNewDocument", { identifier: oldId }).catch(() => {});
      }
      const source = buildPageIsolationScript(buildSnapshotForSession(latestSession));
      const res = await sendCdp(tabId, "Page.addScriptToEvaluateOnNewDocument", { source });
      if (res && res.identifier) {
        tabScriptIds.set(tabId, res.identifier);
      }
    });
  tabRefreshChains.set(tabId, next);
  return next;
}

async function refreshAllTabsForSession(sessionId) {
  const session = state.sessions[sessionId];
  if (!session) return;
  const tasks = [];
  for (const [tidStr, sid] of Object.entries(state.tabToSession)) {
    if (sid === sessionId) {
      tasks.push(refreshTabBootstrapScript(Number(tidStr), session));
    }
  }
  await Promise.all(tasks);
}

// Track DNR rule IDs per tab (using tabId + 100000 to keep positive integer)
function dnrRuleIdForTab(tabId) {
  return 100000 + tabId;
}

async function setDnrStripRuleForTab(tabId, enable) {
  const ruleId = dnrRuleIdForTab(tabId);
  try {
    if (!enable) {
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: [ruleId]
      });
      return;
    }
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [ruleId],
      addRules: [
        {
          id: ruleId,
          priority: 1,
          action: {
            type: "modifyHeaders",
            requestHeaders: [{ header: "cookie", operation: "remove" }],
            responseHeaders: [{ header: "set-cookie", operation: "remove" }]
          },
          condition: {
            tabIds: [tabId],
            resourceTypes: [
              "main_frame",
              "sub_frame",
              "stylesheet",
              "script",
              "image",
              "font",
              "object",
              "xmlhttprequest",
              "ping",
              "csp_report",
              "media",
              "websocket",
              "webtransport",
              "webbundle",
              "other"
            ]
          }
        }
      ]
    });
  } catch {
    // Best-effort DNR fallback
  }
}

async function attachTabDebugger(tabId, sessionId) {
  if (attachingTabs.has(tabId)) {
    return attachingTabs.get(tabId);
  }
  const promise = (async () => {
    const session = state.sessions[sessionId];
    if (!session) return false;

    if (!attachedTabs.has(tabId)) {
      await chrome.debugger.attach({ tabId }, "1.3");
      attachedTabs.add(tabId);
    }

    await Promise.all([
      sendCdp(tabId, "Page.enable"),
      sendCdp(tabId, "Runtime.enable"),
      sendCdp(tabId, "Network.enable"),
      sendCdp(tabId, "Fetch.enable", {
        patterns: [
          { urlPattern: "*", requestStage: "Request" },
          { urlPattern: "*", requestStage: "Response" }
        ]
      })
    ]);

    await sendCdp(tabId, "Runtime.addBinding", { name: "__incogTabSync" });
    await refreshTabBootstrapScript(tabId, session);
    return true;
  })().finally(() => {
    attachingTabs.delete(tabId);
  });

  attachingTabs.set(tabId, promise);
  return promise;
}

async function isolateTab(tabId, existingSessionId = null, reloadIfLoaded = true) {
  await ensureInitialized();
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || !isTabScopeAllowed(tab)) return null;

  const session = existingSessionId && state.sessions[existingSessionId]
    ? state.sessions[existingSessionId]
    : createSessionObject();

  state.tabToSession[String(tabId)] = session.id;
  await saveState();
  await applyTabVisuals(tabId, session, tab.windowId);
  await setDnrStripRuleForTab(tabId, true);

  const url = tab.url || tab.pendingUrl || "";
  if (isAttachableUrl(url)) {
    try {
      await attachTabDebugger(tabId, session.id);
      if (reloadIfLoaded && url && url !== "about:blank") {
        await chrome.tabs.reload(tabId);
      }
    } catch (err) {
      // If attach failed (e.g. restricted page), keep mapping until user navigates
      console.warn("Debugger attach deferred:", err?.message || err);
    }
  }
  return session;
}

async function unisolateTab(tabId) {
  await ensureInitialized();
  const sid = state.tabToSession[String(tabId)];
  delete state.tabToSession[String(tabId)];
  cleanupOrphanedSessions();
  await saveState();
  await applyTabVisuals(tabId, null);
  await setDnrStripRuleForTab(tabId, false);
  tabScriptIds.delete(tabId);
  if (attachedTabs.has(tabId)) {
    attachedTabs.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
  return sid;
}

async function resetSessionForTab(tabId) {
  await ensureInitialized();
  const oldSid = state.tabToSession[String(tabId)];
  const oldSession = oldSid ? state.sessions[oldSid] : null;
  if (!oldSession) return null;

  oldSession.cookies = [];
  oldSession.localStorage = {};
  oldSession.sessionStorage = {};
  await saveState();
  await refreshAllTabsForSession(oldSid);

  // Reload to apply wiped session state cleanly
  if (attachedTabs.has(tabId)) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (tab && tab.url && tab.url !== "about:blank" && isAttachableUrl(tab.url)) {
      await chrome.tabs.reload(tabId);
    } else {
      await sendCdp(tabId, "Runtime.evaluate", {
        expression: "try{window.__incogTabApplyCookies&&window.__incogTabApplyCookies([]);}catch{}"
      }).catch(() => {});
    }
  }
  return oldSession;
}

let manualCreateLock = Promise.resolve();

async function renderBlankReadyBanner(tabId, session) {
  const safeLabel = session.label;
  const safeColor = session.color;
  await sendCdp(tabId, "Runtime.evaluate", {
    expression: `(() => {
      document.title = "Incognito Tab ${safeLabel}";
      if (document.body) {
        document.body.style.cssText = "margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0f172a;color:#e2e8f0;font-family:system-ui,-apple-system,sans-serif;";
        document.body.innerHTML = '<div style="text-align:center;max-width:460px;padding:32px;border:1px solid #1e293b;border-radius:16px;background:#111827;box-shadow:0 20px 50px rgba(0,0,0,0.4)"><div style="display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:999px;background:${safeColor}22;color:${safeColor};border:1px solid ${safeColor}66;font-weight:700;font-size:13px;margin-bottom:14px">ISOLATED SESSION ${safeLabel}</div><h1 style="margin:0 0 10px;font-size:20px;font-weight:600;color:#f8fafc">Per-Tab Incognito Ready</h1><p style="margin:0;font-size:14px;line-height:1.6;color:#94a3b8">Cookies, localStorage, sessionStorage, IndexedDB, and Cache in this tab are completely isolated from all other tabs. Enter any URL in the address bar to begin.</p></div>';
      }
    })()`
  }).catch(() => {});
}

async function openNewIsolatedTab(url = "about:blank", openerWindowId = null, active = true) {
  await ensureInitialized();
  const targetUrl = url && url !== "about:blank" ? url : null;
  const session = createSessionObject();
  let tab = null;

  let releaseLock;
  const prevLock = manualCreateLock;
  manualCreateLock = new Promise((res) => {
    releaseLock = res;
  });
  await prevLock.catch(() => {});

  try {
    let targetWindowId = openerWindowId;
    if (settings.incognitoOnly) {
      let openerWin = null;
      if (targetWindowId !== null) {
        openerWin = await chrome.windows.get(targetWindowId).catch(() => null);
      }
      if (!openerWin || !openerWin.incognito) {
        const allWins = await chrome.windows.getAll({ windowTypes: ["normal"] });
        const existingIncog = allWins.find((w) => w.incognito);
        if (existingIncog) {
          targetWindowId = existingIncog.id;
        } else {
          const allowed = await chrome.extension.isAllowedIncognitoAccess().catch(() => false);
          if (!allowed) {
            delete state.sessions[session.id];
            return { tab: null, session: null, error: "INCOGNITO_NOT_ALLOWED" };
          }
          const newWin = await chrome.windows.create({
            incognito: true,
            url: "about:blank",
            focused: true
          });
          targetWindowId = newWin.id;
          const winTabs = await chrome.tabs.query({ windowId: newWin.id });
          tab = winTabs[0] || null;
        }
      }
    }

    if (!tab) {
      const createProps = { url: "about:blank", active };
      if (targetWindowId !== null) createProps.windowId = targetWindowId;
      tab = await chrome.tabs.create(createProps);
    }

    state.tabToSession[String(tab.id)] = session.id;
    await saveState();
    await applyTabVisuals(tab.id, session, tab.windowId);
    await setDnrStripRuleForTab(tab.id, true);
  } finally {
    releaseLock();
  }

  try {
    await attachTabDebugger(tab.id, session.id);
    if (targetUrl) {
      await chrome.tabs.update(tab.id, { url: targetUrl });
    } else {
      await renderBlankReadyBanner(tab.id, session);
    }
  } catch (err) {
    console.warn("Failed to attach to new isolated tab:", err?.message || err);
  }
  return { tab, session };
}

// --- CDP Event Handling (Fetch interception + Runtime binding bridge) ---

const extraInfoSeen = new Set();          // `${tabId}:${networkId}`
const extraInfoPromises = new Map();      // `${tabId}:${networkId}` -> Promise
const pendingSessionRefreshes = new Map(); // sessionId -> Promise

function clearTabNetworkCaches(tabId) {
  tabRefreshChains.delete(tabId);
  const prefix = `${tabId}:`;
  for (const k of networkUrls.keys()) {
    if (k.startsWith(prefix)) networkUrls.delete(k);
  }
  for (const k of extraInfoWaiters.keys()) {
    if (k.startsWith(prefix)) extraInfoWaiters.delete(k);
  }
  for (const k of extraInfoPromises.keys()) {
    if (k.startsWith(prefix)) extraInfoPromises.delete(k);
  }
  for (const k of extraInfoSeen) {
    if (k.startsWith(prefix)) extraInfoSeen.delete(k);
  }
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source.tabId;
  if (tabId === undefined) return;

  if (method === "Fetch.requestPaused") {
    handleFetchPaused(tabId, params).catch((err) => {
      console.warn("Fetch.requestPaused error:", err?.message || err);
    });
  } else if (method === "Network.requestWillBeSent") {
    if (params.requestId && params.request?.url) {
      networkUrls.set(`${tabId}:${params.requestId}`, params.request.url);
    }
  } else if (method === "Network.responseReceivedExtraInfo") {
    const key = `${tabId}:${params.requestId}`;
    const reqUrlSnapshot = networkUrls.get(key) || "";
    const p = handleResponseExtraInfo(tabId, params, reqUrlSnapshot).catch((err) => {
      console.warn("Network.responseReceivedExtraInfo error:", err?.message || err);
    });
    extraInfoPromises.set(key, p);
  } else if (method === "Runtime.bindingCalled" && params.name === "__incogTabSync") {
    handleRuntimeBinding(tabId, params.payload).catch((err) => {
      console.warn("Runtime.bindingCalled error:", err?.message || err);
    });
  }
});

async function applySetCookiesToSession(tabId, sessionId, session, reqUrl, setCookieHeaders) {
  let nonHttpOnlyChanged = false;
  for (const rawSetCookie of setCookieHeaders) {
    const parsed = parseSetCookie(rawSetCookie, reqUrl, false);
    if (parsed) {
      session.cookies = upsertCookie(session.cookies, parsed);
      if (!parsed.httpOnly) {
        nonHttpOnlyChanged = true;
      }
    }
  }
  await saveState().catch(() => {});

  if (nonHttpOnlyChanged) {
    // Do not await inside ExtraInfo/Response stage (avoids renderer navigation deadlock);
    // instead store pendingRefresh so the next Request stage awaits it before continuing.
    const refreshP = refreshAllTabsForSession(sessionId).finally(() => {
      if (pendingSessionRefreshes.get(sessionId) === refreshP) {
        pendingSessionRefreshes.delete(sessionId);
      }
    });
    pendingSessionRefreshes.set(sessionId, refreshP);

    const nonHttpOnly = pruneExpiredCookies(session.cookies).filter((c) => !c.httpOnly);
    sendCdp(tabId, "Runtime.evaluate", {
      expression: `try{window.__incogTabApplyCookies&&window.__incogTabApplyCookies(${JSON.stringify(nonHttpOnly)});}catch{}`
    }).catch(() => {});
  }
}

async function handleResponseExtraInfo(tabId, params, reqUrlSnapshot = "") {
  await ensureInitialized();
  const key = `${tabId}:${params.requestId}`;

  const sessionId = state.tabToSession[String(tabId)];
  const session = sessionId ? state.sessions[sessionId] : null;
  const headers = params.headers || {};
  let rawSetCookie = null;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "set-cookie") {
      rawSetCookie = v;
      break;
    }
  }

  if (session && rawSetCookie) {
    const reqUrl = reqUrlSnapshot || networkUrls.get(key) || "";
    const lines = Array.isArray(rawSetCookie)
      ? rawSetCookie
      : String(rawSetCookie).split(/\r?\n/).filter(Boolean);
    if (reqUrl && lines.length > 0) {
      await applySetCookiesToSession(tabId, sessionId, session, reqUrl, lines);
    }
  }

  extraInfoSeen.add(key);
  const waiter = extraInfoWaiters.get(key);
  if (waiter) {
    extraInfoWaiters.delete(key);
    waiter();
  }
}

async function handleFetchPaused(tabId, params) {
  await ensureInitialized();
  const sessionId = state.tabToSession[String(tabId)];
  const session = sessionId ? state.sessions[sessionId] : null;
  const requestId = params.requestId;

  const isResponseStage = params.responseStatusCode !== undefined || params.responseErrorReason !== undefined;
  const netKey = params.networkId ? `${tabId}:${params.networkId}` : null;

  if (!isResponseStage && netKey) {
    extraInfoSeen.delete(netKey);
    extraInfoPromises.delete(netKey);
    if (params.request?.url) {
      networkUrls.set(netKey, params.request.url);
    }
  }

  if (!session) {
    if (isResponseStage) {
      await sendCdp(tabId, "Fetch.continueResponse", { requestId }).catch(() => {});
    } else {
      await sendCdp(tabId, "Fetch.continueRequest", { requestId }).catch(() => {});
    }
    return;
  }

  if (!isResponseStage) {
    // Ensure any updated bootstrap script from a prior redirect finishes registering
    const pendingRefresh = pendingSessionRefreshes.get(sessionId);
    if (pendingRefresh) {
      await Promise.race([pendingRefresh, new Promise((r) => setTimeout(r, 150))]);
    }

    // REQUEST STAGE: strip any profile cookies and inject isolated session cookies
    const reqUrl = params.request?.url || "";
    const rawHeaders = params.request?.headers || {};
    const headerList = [];
    for (const [name, value] of Object.entries(rawHeaders)) {
      if (name.toLowerCase() === "cookie") continue;
      headerList.push({ name, value: String(value) });
    }

    const cookieHeader = formatCookieHeader(session.cookies, reqUrl, { includeHttpOnly: true });
    if (cookieHeader) {
      headerList.push({ name: "Cookie", value: cookieHeader });
    }

    await sendCdp(tabId, "Fetch.continueRequest", {
      requestId,
      headers: headerList
    }).catch(() => {});
    return;
  }

  // RESPONSE STAGE: ensure Network.responseReceivedExtraInfo (and Set-Cookie processing) finishes first
  if (params.responseErrorReason) {
    await sendCdp(tabId, "Fetch.continueResponse", { requestId }).catch(() => {});
    return;
  }

  if (netKey) {
    const pendingExtra = extraInfoPromises.get(netKey);
    if (pendingExtra) {
      await pendingExtra;
    } else if (!extraInfoSeen.has(netKey)) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          extraInfoWaiters.delete(netKey);
          resolve();
        }, 100);
        extraInfoWaiters.set(netKey, () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  const responseHeaders = params.responseHeaders || [];
  const setCookieHeaders = [];
  const filteredHeaders = [];

  for (const h of responseHeaders) {
    if (h.name && h.name.toLowerCase() === "set-cookie") {
      setCookieHeaders.push(h.value || "");
    } else {
      filteredHeaders.push(h);
    }
  }

  if (setCookieHeaders.length === 0) {
    await sendCdp(tabId, "Fetch.continueResponse", { requestId }).catch(() => {});
    return;
  }

  const reqUrl = params.request?.url || "";
  await applySetCookiesToSession(tabId, sessionId, session, reqUrl, setCookieHeaders);

  await sendCdp(tabId, "Fetch.continueResponse", {
    requestId,
    responseCode: params.responseStatusCode,
    responseHeaders: filteredHeaders
  }).catch(() => {});
}

async function handleRuntimeBinding(tabId, rawPayload) {
  await ensureInitialized();
  const sessionId = state.tabToSession[String(tabId)];
  const session = sessionId ? state.sessions[sessionId] : null;
  if (!session) return;

  let msg;
  try {
    msg = JSON.parse(rawPayload);
  } catch {
    return;
  }

  if (msg.type === "setCookie") {
    const parsed = parseSetCookie(msg.raw || "", msg.url || "", true);
    if (parsed) {
      session.cookies = upsertCookie(session.cookies, parsed);
      await saveState().catch(() => {});
      await refreshAllTabsForSession(sessionId);
    }
  } else if (msg.type === "storage") {
    const storeKey = msg.kind === "session" ? "sessionStorage" : "localStorage";
    const origin = msg.origin || "null";
    if (!session[storeKey]) session[storeKey] = {};
    if (!session[storeKey][origin]) session[storeKey][origin] = {};

    if (msg.op === "set") {
      session[storeKey][origin][msg.key] = msg.value;
    } else if (msg.op === "remove") {
      delete session[storeKey][origin][msg.key];
    } else if (msg.op === "clear") {
      session[storeKey][origin] = {};
    }
    scheduleSaveState();
    await refreshAllTabsForSession(sessionId);
  }
}

// --- Chrome Debugger & Tab Lifecycle Listeners ---

chrome.debugger.onDetach.addListener(async (source, reason) => {
  await ensureInitialized();
  const tabId = source.tabId;
  if (tabId === undefined) return;
  attachedTabs.delete(tabId);
  tabScriptIds.delete(tabId);
  clearTabNetworkCaches(tabId);

  // If user clicked Cancel on debug banner or DevTools took over, unisolate unless tab is closing
  if (reason === "canceled_by_user" || reason === "replaced_with_devtools") {
    if (state.tabToSession[String(tabId)]) {
      delete state.tabToSession[String(tabId)];
      cleanupOrphanedSessions();
      await saveState();
      await applyTabVisuals(tabId, null);
      await setDnrStripRuleForTab(tabId, false);
    }
  }
});

chrome.tabs.onCreated.addListener(async (tab) => {
  await ensureInitialized();
  await manualCreateLock.catch(() => {});
  if (state.tabToSession[String(tab.id)]) return;
  if (!isTabScopeAllowed(tab)) return;

  const openerSid = tab.openerTabId ? state.tabToSession[String(tab.openerTabId)] : null;
  const pending = tab.pendingUrl || tab.url || "";

  // Case 1: Popup or target=_blank link opened from an isolated tab
  if (openerSid && settings.inheritPopups && pending !== "chrome://newtab/") {
    await isolateTab(tab.id, openerSid, false);
    return;
  }

  // Case 2: Auto-isolate blank new tabs
  if (settings.autoIsolateNewTabs) {
    if (pending === "chrome://newtab/" || pending === "" || pending === "about:blank") {
      const session = createSessionObject();
      state.tabToSession[String(tab.id)] = session.id;
      await saveState();
      await applyTabVisuals(tab.id, session, tab.windowId);
      await setDnrStripRuleForTab(tab.id, true);
      if (pending === "chrome://newtab/") {
        await chrome.tabs.update(tab.id, { url: "about:blank" }).catch(() => {});
      }
      await attachTabDebugger(tab.id, session.id).catch(() => {});
      if (pending === "chrome://newtab/" || pending === "about:blank" || pending === "") {
        await renderBlankReadyBanner(tab.id, session);
      }
    } else {
      await isolateTab(tab.id, null, false);
    }
  }
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await ensureInitialized();
  const sid = state.tabToSession[String(tabId)];
  if (!sid) return;
  const session = state.sessions[sid];
  if (!session) return;

  await applyTabVisuals(tabId, session, tab.windowId);

  const url = changeInfo.url || tab.url || "";
  if (url && isAttachableUrl(url) && !attachedTabs.has(tabId)) {
    await attachTabDebugger(tabId, sid).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ensureInitialized();
  attachedTabs.delete(tabId);
  tabScriptIds.delete(tabId);
  clearTabNetworkCaches(tabId);
  await setDnrStripRuleForTab(tabId, false);

  if (state.tabToSession[String(tabId)]) {
    delete state.tabToSession[String(tabId)];
    cleanupOrphanedSessions();
    await saveState();
  }
});

chrome.tabs.onReplaced.addListener(async (addedTabId, removedTabId) => {
  await ensureInitialized();
  const sid = state.tabToSession[String(removedTabId)];
  if (sid) {
    delete state.tabToSession[String(removedTabId)];
    state.tabToSession[String(addedTabId)] = sid;
    await setDnrStripRuleForTab(removedTabId, false);
    await setDnrStripRuleForTab(addedTabId, true);
    await saveState();
    await applyTabVisuals(addedTabId, state.sessions[sid]);
  }
});

// --- Context Menus & Keyboard Shortcuts ---

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "open-link-isolated",
      title: "Open link in new isolated incognito tab",
      contexts: ["link"]
    });
    chrome.contextMenus.create({
      id: "open-new-isolated-tab",
      title: "Open new isolated incognito tab",
      contexts: ["page", "action"]
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "open-link-isolated" && info.linkUrl) {
    await openNewIsolatedTab(info.linkUrl, tab?.windowId ?? null, true);
  } else if (info.menuItemId === "open-new-isolated-tab") {
    await openNewIsolatedTab("about:blank", tab?.windowId ?? null, true);
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command === "new-isolated-tab") {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    await openNewIsolatedTab("about:blank", activeTab?.windowId ?? null, true);
  }
});

// --- Popup RPC Message Handler ---

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  (async () => {
    await ensureInitialized();

    if (msg.type === "GET_STATUS") {
      const tabs = await chrome.tabs.query({});
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeSid = activeTab ? state.tabToSession[String(activeTab.id)] : null;
      const isolatedTabs = [];

      for (const t of tabs) {
        const sid = state.tabToSession[String(t.id)];
        if (sid && state.sessions[sid]) {
          const sess = state.sessions[sid];
          const validCookies = pruneExpiredCookies(sess.cookies);
          const domains = Array.from(new Set(validCookies.map((c) => c.domain)));
          const storageKeysCount = Object.values(sess.localStorage || {}).reduce(
            (acc, obj) => acc + Object.keys(obj || {}).length,
            0
          );
          isolatedTabs.push({
            tabId: t.id,
            windowId: t.windowId,
            title: t.title || t.url || "New Isolated Tab",
            url: t.url || "",
            sessionId: sess.id,
            label: sess.label,
            color: sess.color,
            cookieCount: validCookies.length,
            cookieNames: validCookies.map((c) => `${c.name} (${c.domain})`),
            storageKeysCount,
            domains,
            attached: attachedTabs.has(t.id)
          });
        }
      }

      const incognitoAllowed = await chrome.extension.isAllowedIncognitoAccess().catch(() => false);
      sendResponse({
        ok: true,
        settings,
        incognitoAllowed,
        activeTab: activeTab
          ? {
              tabId: activeTab.id,
              incognito: Boolean(activeTab.incognito),
              url: activeTab.url || "",
              title: activeTab.title || "",
              attachable: isAttachableUrl(activeTab.url || ""),
              allowedByScope: isTabScopeAllowed(activeTab),
              sessionId: activeSid || null,
              session: activeSid && state.sessions[activeSid]
                ? {
                    id: state.sessions[activeSid].id,
                    label: state.sessions[activeSid].label,
                    color: state.sessions[activeSid].color,
                    cookieCount: pruneExpiredCookies(state.sessions[activeSid].cookies).length,
                    attached: attachedTabs.has(activeTab.id)
                  }
                : null
            }
          : null,
        isolatedTabs
      });
      return;
    }

    if (msg.type === "NEW_ISOLATED_TAB") {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      const result = await openNewIsolatedTab(
        msg.url || "about:blank",
        activeTab?.windowId ?? null,
        true
      );
      if (!result.tab) {
        sendResponse({ ok: false, error: result.error || "Failed to open isolated tab" });
        return;
      }
      sendResponse({
        ok: true,
        tabId: result.tab.id,
        sessionId: result.session.id,
        label: result.session.label
      });
      return;
    }

    if (msg.type === "ISOLATE_TAB") {
      const session = await isolateTab(msg.tabId, null, true);
      sendResponse({ ok: !!session, session });
      return;
    }

    if (msg.type === "UNISOLATE_TAB") {
      await unisolateTab(msg.tabId);
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "RESET_TAB_SESSION") {
      const session = await resetSessionForTab(msg.tabId);
      sendResponse({ ok: !!session });
      return;
    }

    if (msg.type === "FOCUS_TAB") {
      const tab = await chrome.tabs.update(msg.tabId, { active: true });
      if (tab && tab.windowId) {
        await chrome.windows.update(tab.windowId, { focused: true });
      }
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "CLOSE_TAB") {
      await chrome.tabs.remove(msg.tabId).catch(() => {});
      sendResponse({ ok: true });
      return;
    }

    if (msg.type === "UPDATE_SETTINGS") {
      settings = { ...settings, ...(msg.settings || {}) };
      await chrome.storage.local.set({ incogSettings: settings });
      if (settings.incognitoOnly) {
        // Restore any non-incognito tabs back to normal untouched state
        const tabs = await chrome.tabs.query({});
        for (const t of tabs) {
          if (!t.incognito && state.tabToSession[String(t.id)]) {
            await unisolateTab(t.id);
          }
        }
      }
      sendResponse({ ok: true, settings });
      return;
    }

    if (msg.type === "OPEN_EXTENSION_SETTINGS") {
      await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
      sendResponse({ ok: true });
      return;
    }

    sendResponse({ ok: false, error: "Unknown message type" });
  })();
  return true;
});
