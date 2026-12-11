async function sendMessage(msg) {
  return chrome.runtime.sendMessage(msg);
}

function renderStatus(data) {
  if (!data || !data.ok) return;

  const incognitoOnlyToggle = document.getElementById("toggle-incognito-only");
  const autoToggle = document.getElementById("toggle-auto-isolate");
  const inheritToggle = document.getElementById("toggle-inherit-popups");
  incognitoOnlyToggle.checked = Boolean(data.settings?.incognitoOnly);
  autoToggle.checked = Boolean(data.settings?.autoIsolateNewTabs);
  inheritToggle.checked = Boolean(data.settings?.inheritPopups);

  const warnEl = document.getElementById("incognito-warning");
  warnEl.hidden = Boolean(data.incognitoAllowed);

  const badgeEl = document.getElementById("current-badge");
  const urlEl = document.getElementById("current-url");
  const actionsEl = document.getElementById("current-actions");
  actionsEl.innerHTML = "";

  const active = data.activeTab;
  if (!active) {
    badgeEl.textContent = "No active tab";
    badgeEl.className = "pill pill-muted";
    badgeEl.style.background = "";
    badgeEl.style.color = "";
    urlEl.textContent = "—";
  } else {
    urlEl.textContent = active.url || active.title || "about:blank";
    if (active.session) {
      badgeEl.textContent = `Isolated · ${active.session.label} (${active.session.cookieCount} cookies)`;
      badgeEl.className = "pill";
      badgeEl.style.background = active.session.color + "28";
      badgeEl.style.color = "#fff";
      badgeEl.style.border = `1px solid ${active.session.color}`;

      const resetBtn = document.createElement("button");
      resetBtn.className = "btn btn-sm";
      resetBtn.textContent = "Wipe Cookies & Reload";
      resetBtn.addEventListener("click", async () => {
        await sendMessage({ type: "RESET_TAB_SESSION", tabId: active.tabId });
        await refresh();
      });

      const unisolateBtn = document.createElement("button");
      unisolateBtn.className = "btn btn-sm btn-danger";
      unisolateBtn.textContent = "Exit Isolation";
      unisolateBtn.addEventListener("click", async () => {
        await sendMessage({ type: "UNISOLATE_TAB", tabId: active.tabId });
        await refresh();
      });

      actionsEl.appendChild(resetBtn);
      actionsEl.appendChild(unisolateBtn);
    } else {
      const blockedByIncognitoOnly = Boolean(data.settings?.incognitoOnly && !active.incognito);
      badgeEl.textContent = blockedByIncognitoOnly ? "Normal Chrome (Untouched)" : "Normal (Shared Profile)";
      badgeEl.className = "pill pill-muted";
      badgeEl.style.background = "";
      badgeEl.style.color = "";
      badgeEl.style.border = "";

      const isolateBtn = document.createElement("button");
      isolateBtn.className = "btn btn-sm btn-primary";
      isolateBtn.textContent = "Isolate This Tab";
      isolateBtn.disabled = !active.attachable || blockedByIncognitoOnly;
      if (blockedByIncognitoOnly) {
        isolateBtn.title = "Incognito-only mode is enabled so regular Chrome stays untouched";
      } else if (!active.attachable) {
        isolateBtn.title = "Chrome blocks extensions from isolating chrome:// or extension pages";
      }
      isolateBtn.addEventListener("click", async () => {
        await sendMessage({ type: "ISOLATE_TAB", tabId: active.tabId });
        await refresh();
      });
      actionsEl.appendChild(isolateBtn);
    }
  }

  const listEl = document.getElementById("sessions-list");
  const countEl = document.getElementById("session-count");
  const tabs = data.isolatedTabs || [];
  countEl.textContent = String(tabs.length);
  listEl.innerHTML = "";

  if (tabs.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "No isolated tabs open. Click '+ New Isolated Tab' to start.";
    listEl.appendChild(empty);
    return;
  }

  for (const item of tabs) {
    const row = document.createElement("div");
    row.className = "session-item" + (active && active.tabId === item.tabId ? " is-active" : "");

    const main = document.createElement("div");
    main.className = "session-main";
    main.title = "Click to switch to this tab";
    main.addEventListener("click", async () => {
      await sendMessage({ type: "FOCUS_TAB", tabId: item.tabId });
      window.close();
    });

    const tag = document.createElement("span");
    tag.className = "session-tag";
    tag.textContent = item.label;
    tag.style.background = item.color;

    const info = document.createElement("div");
    info.className = "session-info";

    const title = document.createElement("div");
    title.className = "session-title";
    title.textContent = item.title;

    const meta = document.createElement("div");
    meta.className = "session-meta";
    const cookiePreview = item.cookieNames && item.cookieNames.length
      ? item.cookieNames.slice(0, 3).join(", ")
      : "no cookies yet";
    meta.textContent = `${item.cookieCount} cookies · ${item.storageKeysCount} keys · ${cookiePreview}`;
    if (item.cookieNames && item.cookieNames.length) {
      meta.title = item.cookieNames.join("\n");
    }

    info.appendChild(title);
    info.appendChild(meta);
    main.appendChild(tag);
    main.appendChild(info);

    const btns = document.createElement("div");
    btns.className = "session-btns";

    const resetBtn = document.createElement("button");
    resetBtn.className = "btn btn-sm";
    resetBtn.textContent = "Reset";
    resetBtn.title = "Wipe this tab's cookies and storage";
    resetBtn.addEventListener("click", async () => {
      await sendMessage({ type: "RESET_TAB_SESSION", tabId: item.tabId });
      await refresh();
    });

    const closeBtn = document.createElement("button");
    closeBtn.className = "btn btn-sm btn-danger";
    closeBtn.textContent = "×";
    closeBtn.title = "Close tab and destroy session";
    closeBtn.addEventListener("click", async () => {
      await sendMessage({ type: "CLOSE_TAB", tabId: item.tabId });
      await refresh();
    });

    btns.appendChild(resetBtn);
    btns.appendChild(closeBtn);
    row.appendChild(main);
    row.appendChild(btns);
    listEl.appendChild(row);
  }
}

async function refresh() {
  const data = await sendMessage({ type: "GET_STATUS" });
  renderStatus(data);
}

document.addEventListener("DOMContentLoaded", async () => {
  document.getElementById("btn-new-tab").addEventListener("click", async () => {
    const res = await sendMessage({ type: "NEW_ISOLATED_TAB" });
    if (res && res.ok) {
      window.close();
    } else {
      await refresh();
    }
  });

  document.getElementById("btn-open-ext-settings").addEventListener("click", async () => {
    await sendMessage({ type: "OPEN_EXTENSION_SETTINGS" });
    window.close();
  });

  document.getElementById("toggle-incognito-only").addEventListener("change", async (e) => {
    await sendMessage({
      type: "UPDATE_SETTINGS",
      settings: { incognitoOnly: e.target.checked }
    });
    await refresh();
  });

  document.getElementById("toggle-auto-isolate").addEventListener("change", async (e) => {
    await sendMessage({
      type: "UPDATE_SETTINGS",
      settings: { autoIsolateNewTabs: e.target.checked }
    });
  });

  document.getElementById("toggle-inherit-popups").addEventListener("change", async (e) => {
    await sendMessage({
      type: "UPDATE_SETTINGS",
      settings: { inheritPopups: e.target.checked }
    });
  });

  await refresh();
});
