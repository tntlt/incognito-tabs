# Incognito Tabs — Per-Tab Cookie & Session Isolation

[![Manifest V3](https://img.shields.io/badge/Chrome-Manifest%20V3-4f46e5)](https://developer.chrome.com/docs/extensions/develop/migrate/what-is-mv3)
[![Latest Release](https://img.shields.io/badge/release-v1.0.0-10b981)](https://github.com/tntlt/incognito-tabs/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A Chrome Manifest V3 extension that gives **each Incognito tab its own isolated cookies and storage**, so you can sign in or register multiple accounts on the same website side-by-side without affecting your regular Chrome browser.

> [!WARNING]
> **Do NOT close the `"started debugging this browser"` bar!**
> Chrome displays this bar because `chrome.debugger` is required to isolate `HttpOnly` cookies per tab. Leave that bar open while using isolated tabs — clicking **Cancel**, clicking **`×`**, or pressing **`F12` (DevTools)** detaches the debugger and immediately breaks isolation for those tabs. *(To hide the bar permanently without breaking isolation, launch Chrome with `--silent-debugger-extension-api` — see [Important Notes](#important-notes--limitations).)*

![Incognito Tabs Popup](docs/popup-screenshot.png)

---

## Why This Extension Exists

By default, Chrome's Incognito mode uses **one shared cookie jar** across every tab in every Incognito window—if you log into an account in Tab 1, Tab 2 is immediately logged into the same account.

**Incognito Tabs** isolates each tab (`S1`, `S2`, `S3`…) with its own virtual cookie jar and client-side storage while leaving your regular (non-Incognito) Chrome windows completely untouched.

---

## What Gets Isolated Per Tab

Each isolated tab receives an independent session (`S1`, `S2`, …) with its own:

- **HTTP `Cookie` & `Set-Cookie` headers** (including **`HttpOnly`**, `Secure`, `Domain`, `Path`, `Expires` / `Max-Age`, `__Host-`, and `__Secure-` cookies across redirects and `fetch()` / XHR requests)
- **`document.cookie`** (bidirectional sync with HTTP requests)
- **`localStorage`** and **`sessionStorage`**
- **`IndexedDB`** databases
- **`CacheStorage`** (`caches`)
- **`BroadcastChannel`** messages
- **Service Worker registration disabled** (prevents background service workers from sharing state across tabs)

---

## Key Features

- **Incognito-Only Mode (default ON):** Regular Chrome tabs are never modified, attached, or grouped—your normal browsing profile stays in its original state.
- **Auto-Isolate New Incognito Tabs (default ON):** Every new tab opened in an Incognito window (`Ctrl+Shift+N`, `Ctrl+T`, or `target="_blank"` links) automatically gets its own fresh session.
- **Color-Coded Tab Groups:** Each isolated tab is marked directly on Chrome's tab strip with a colored Tab Group badge (`S1` Blue, `S2` Green, `S3` Yellow, `S4` Pink, `S5` Cyan, `S6` Purple, `S7` Red, `S8` Orange — cycling for `S9+`).
- **Live Cookie & Storage Preview:** Inspect held cookie names/domains and storage key counts per tab directly inside the popup.
- **One-Click Reset & Cleanup:** Wipe any tab's cookies and storage (`Reset` / `Wipe Cookies & Reload`) without touching other tabs. Closing all isolated tabs automatically deletes all session data and resets the counter back to `S1`.
- **Shortcuts & Context Menu:**
  - Keyboard shortcut: `Alt+Shift+I` opens a new isolated tab.
  - Right-click any link → **Open link in new isolated incognito tab**.

---

## Installation (Load Unpacked)

1. Download the latest ZIP from [**Releases**](https://github.com/tntlt/incognito-tabs/releases/latest) and extract it (or clone via Git):
   ```bash
   git clone https://github.com/tntlt/incognito-tabs.git
   ```
2. Open **`chrome://extensions`** in Chrome.
3. Enable **Developer mode** (toggle in the top-right corner).
4. Click **Load unpacked** and select the extracted/cloned folder (containing `manifest.json`).
5. Click **Details** on **Incognito Tabs** and enable **Allow in Incognito** *(required by Chrome so the extension can run inside Incognito windows)*.

---

## Usage Guide

1. Open an Incognito window (`Ctrl+Shift+N`) or click **+ New Isolated Tab** in the extension popup.
2. Each tab you open in Incognito is automatically assigned a colored group pill (**`S1`**, **`S2`**, **`S3`**…) and an independent cookie jar.
3. Navigate to any site and log into Account A in `S1`, Account B in `S2`, Account C in `S3`, etc.
4. Click the **Incognito Tabs** toolbar icon anytime to:
   - See held cookie names/domains and storage key counts per tab
   - Switch to, reset, or close any isolated tab
   - Toggle settings:
     - **Incognito windows only:** Keeps regular Chrome completely untouched (recommended).
     - **Auto-isolate all new tabs:** Automatically isolates every newly opened tab.
     - **Popups inherit parent session:** Keep unchecked if every tab should have separate cookies; enable temporarily if a site opens an OAuth login popup that needs to share its parent tab's session.

---

## Important Notes & Limitations

- **Chrome's Debugging Infobar (`"started debugging this browser"`):**
  Chrome has no native per-tab cookie container API (unlike Firefox Containers), so isolating `HttpOnly` cookies requires `chrome.debugger`. While isolated tabs are active, Chrome shows a top bar: `"Incognito Tabs — Per-Tab Cookie & Session Isolation" started debugging this browser`.
  - **Leave this bar open** — clicking **Cancel** or **`×`** detaches `chrome.debugger` and ends isolation for your tabs.
  - *(Optional)* To hide that bar permanently on Windows, add `--silent-debugger-extension-api` to your Chrome shortcut's **Target** field:
    ```text
    "C:\Program Files\Google\Chrome\Application\chrome.exe" --silent-debugger-extension-api
    ```
    Close all Chrome windows (including any background tray instance) and relaunch from that shortcut.
- **Avoid pressing `F12` (DevTools) on an isolated tab:** Chrome only allows one debugger per tab, so opening DevTools detaches the extension and ends isolation for that tab. Use the extension popup to inspect held cookies instead.
- **Background Chrome processes:** Session numbering (`S1`, `S2`, …) resets to `S1` automatically as soon as all isolated tabs are closed, and all old session IDs use unique internal random prefixes (`__incog_s_<n>_<random>__:`) so data never carries over between sessions.

---

## Project Structure

| File | Purpose |
| --- | --- |
| `manifest.json` | Manifest V3 permissions (`debugger`, `tabs`, `tabGroups`, `storage`, `contextMenus`, `declarativeNetRequest`) and shortcut configuration |
| `background.js` | Service worker managing per-tab sessions, `chrome.debugger` (`Fetch`, `Network`, `Page`, `Runtime`), DNR header rules, and Tab Group coloring |
| `cookie_jar.js` | RFC 6265 cookie parser, expiry/domain/path matcher, and `Cookie` header formatter |
| `page_isolation.js` | `MAIN`-world bootstrap script isolating `document.cookie`, `localStorage`, `sessionStorage`, `IndexedDB`, `CacheStorage`, `BroadcastChannel`, and `ServiceWorker` |
| `popup.html` / `popup.css` / `popup.js` | Extension popup UI for session management, cookie preview, and settings |
| `icons/` | Extension icons (`16px`, `48px`, `128px`) |

---

## License

[MIT](LICENSE)
