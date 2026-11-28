# 🐱 Keepass Cat — KeePass Browser Extension

English | [中文](README_CN.md)

🚀 Quick Start：[Chrome Web Store](https://chromewebstore.google.com/detail/keepass-cat/mafedpebfdpojojcgdmgkljcboehlegf) · [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/keepass-cat/)
---
[![Releases](https://img.shields.io/badge/releases-latest-blue)](https://github.com/helloworldbugs/keepass-cat/releases)
[![License](https://img.shields.io/badge/license-MIT-green)](LICENSE)
[![CI](https://img.shields.io/badge/build-passing-brightgreen)](https://github.com/helloworldbugs/keepass-cat/actions)

> Keepass Cat is a lightweight, open-source KeePass browser extension that connects your existing KeePass database (.kdbx) directly to your browser, enabling password autofill and full entry management — create, read, edit, and delete. You can ditch local KeePass / KeePassXC clients entirely: a browser extension is all you need.

---

## 📋 Table of Contents

- [🐱 Keepass Cat — KeePass Browser Extension](#-keepass-cat--keepass-browser-extension)
  - [🚀 Quick Start：Chrome Web Store · Firefox Add-ons](#-quick-startchrome-web-store--firefox-add-ons)
  - [📋 Table of Contents](#-table-of-contents)
  - [✨ Features](#-features)
  - [🗄️ Database Management](#️-database-management)
    - [Entry Operations](#entry-operations)
    - [🧩 Custom Fields](#-custom-fields)
    - [✏️ Editing an Entry](#️-editing-an-entry)
    - [🕘 Entry History](#-entry-history)
    - [🕐 Expiry and Expired Entries](#-expiry-and-expired-entries)
    - [📁 Group Management](#-group-management)
    - [🔐 OTP Two-Factor Authentication](#-otp-two-factor-authentication)
    - [🤖 External Access (local AI via MCP)](#-external-access-local-ai-via-mcp)
  - [⌨️ Keyboard Shortcuts](#️-keyboard-shortcuts)
  - [🧠 4-Level URL Matching](#-4-level-url-matching)
    - [Matching Levels](#matching-levels)
    - [Matching Flow](#matching-flow)
    - [Badge Count Logic](#badge-count-logic)
    - [Regular Expression Matching](#regular-expression-matching)
  - [⚡ Autofill Engine](#-autofill-engine)
    - [Trigger Methods](#trigger-methods)
    - [Field Detection Algorithm](#field-detection-algorithm)
    - [Iframe Cross-Origin Autofill](#iframe-cross-origin-autofill)
  - [☁️ Storage Backends](#️-storage-backends)
    - [Storage Backend Architecture](#storage-backend-architecture)
    - [Local file (Chrome only)](#local-file-chrome-only)
  - [🔐 Security Design](#-security-design)
    - [Encrypted Storage (cache obfuscation, not a confidentiality boundary)](#encrypted-storage-cache-obfuscation-not-a-confidentiality-boundary)
    - [Known Risks and Boundaries](#known-risks-and-boundaries)
    - [Two-Tier Memory System](#two-tier-memory-system)
    - [Forget Timer](#forget-timer)
    - [Security Principles](#security-principles)
    - [Keyfiles](#keyfiles)
  - [🏗️ Tech Stack](#️-tech-stack)
  - [📐 Architecture Overview](#-architecture-overview)
    - [Data Flow](#data-flow)
  - [🧪 Testing and Verification](#-testing-and-verification)
  - [🙏 Acknowledgements](#-acknowledgements)

---

## ✨ Features

| Feature | Description |
|---------|-------------|
| 🕐 **Forget Timer** | Configurable unlock remember period: 30 minutes → forever, auto-clears on expiry |
| 🔢 **Badge Count** | Real-time count of matching password entries shown on the extension icon |
| ⚡ **One-Click Autofill** | Click an entry to autofill username and password; two-step logins (username first, password after the next step) fill one field per trigger |
| 🧠 **4-Level Matching** | Original 4-level URL matching (with regex support) that ranks the best-matching entry |
| ✏️ **CRUD** | Edit title, username, password (with strong password generator), URL, notes, custom fields, and OTP right in the popup; saves back to the KDBX file (on WebDAV, or a local file in Chrome) |
| 🕘 **Version History** | Open an entry's past versions, see which fields each one changed, preview a version read-only (password in clear), then restore it — the replaced state is kept, so a restore can be undone — or delete it; both apply only on Save |
| 🕐 **Expiry Date** | Give an entry an expiry date with one-click presets (never / now / 1 week … 1 year / custom); expired entries are skipped by default and marked in the database view |
| 🖱️ **In-page Fill Icon** | A small key button inside login fields lists the matching entries and fills one; can be switched off |
| 🔽 **Fill on Page Load** | Optional: fill the only matching entry as soon as the page finishes loading, while the fields are still empty |
| 🆕 **Database Creation** | Create a new KDBX4 + Argon2 database from Settings (optional key file) and change its unlock password or key file later |
| 🔑 **Key File Manager** | Create or import key files in the extension and reuse them across databases |
| 🧩 **Custom Fields** | Arbitrary per-entry name/value fields with an optional **Protect** flag, stored as KDBX protected strings |
| 📂 **Group Management** | Create, rename, and delete groups; move entries between groups |
| 🗑 **Recycle Bin** | Deletes go to the database's own recycle bin: restore to the original group, inspect deleted groups, delete permanently or empty it; can be switched off |
| 🤖 **External Access** | Local AI tools (CodeX, Claude Code, DeepSeek Harness) read the unlocked vault through a local MCP bridge: one-time pairing codes, per-scope permissions, OTP codes without secrets, immediate revocation, live connection status and an audit log |
| 🔐 **OTP 2FA** | One-click copy of OTP codes (with countdown), with edit support (`otpauth://`) |
| 🔄 **WebDAV Sync** | WebDAV cloud sync (Jianguoyun / Nextcloud and other self-hosted services), auto-writes changes back |
| 📄 **Local File** *(Chrome only)* | Open a `.kdbx` file from your computer and read/write it in place (File System Access API); no upload, and external changes are detected before saving |
| 🌍 **i18n (EN & ZH)** | Full English/Chinese UI, follows the browser's UI language |
| 🛡️ **Manifest V3** | Full Chrome MV3 support, plus Firefox MV2 |

---

## 🗄️ Database Management

### Entry Operations

| Action | Description |
|--------|-------------|
| ➕ **Create** | Fill in title, username, password, URL (regex supported), notes, and select a group |
| ✏️ **Edit** | Click the pencil icon, modify any field, then click **Save** in the top-right of the pinned top bar |
| 🗑️ **Delete** | In the bar pinned to the bottom of the edit page; two clicks — the second one confirms; uploads immediately after the second click |
| 🕘 **History** | The row under the top bar lists earlier versions, newest first, each with the fields it changed. Pick one to preview it read-only, then **Restore** (turns it into the editable entry) or **Delete** it — Save applies either |
| 🕐 **Expiry** | Left side of the bottom bar: clock + current value. Presets: never / now / 1 week / 2 weeks / 1 month / 3 months / 6 months / 1 year / custom |
| 🧩 **Custom Fields** | Add, rename, edit, and remove arbitrary name/value fields at the bottom of the edit page; each field has a **Protect** checkbox |
| 📋 **Copy** | One-click copy of username or password to the clipboard |
| 🔗 **Open URL** | Click the icon to open the entry URL in a new tab |
| 🔑 **Generate Password** | Click the key icon to generate a 16-20 character mixed password |
| 🔐 **OTP** | Clock icon on list items copies the current code (with countdown); added via `otpauth://` in the edit page |

### 🧩 Custom Fields

- Any entry can carry extra name/value fields alongside Title / Username / Password / URL / Notes; add, rename, edit and remove them in the edit page
- Every field has a **Protect** checkbox; when it is on, the value is written to the KDBX file as a protected string — the same flag KeePass uses for "Protect value in process memory" — and turning it off rewrites the value as plain text
- Names that collide with built-in fields (`Title`, `UserName`, `Password`, `URL`, `Notes`), the `otp` seed field, or their legacy lowerCamel twins (`title`, `userName`, `password`, `url`, `notes`) are rejected, case-insensitively
- Renaming writes the new name and removes the old one, so KeePass never sees a duplicate

### ✏️ Editing an Entry

- Save is in the top-right of the pinned top bar, which stays visible however far you scroll
- The footer bar is pinned to the bottom as well: expiry on the left, Delete on the right; Delete needs two clicks, the second one confirms
- The back arrow leaves without saving
- Save results and errors appear just under the top bar and clear themselves (errors after about 5 seconds)

### 🕘 Entry History

KDBX entries can carry a history list of full snapshots, usually written by KeePass / KeePassXC. The row under the top bar opens it:

- The list is newest first; the first row is the current version
- Each version shows its modification time and the fields that edit touched (title, username, password, URL, notes, OTP, custom fields, expiry), worked out against the version before it
- Selecting a version previews it read-only: the password is shown in clear (the eye masks it again), the text can still be selected and copied, and nothing can be edited
- **Restore** turns the preview into the normal edit form; Save writes it and first pushes the state being replaced into history, so a restore can itself be undone
- **Delete** hides that version from the list; Save drops it from the file
- Nothing is written until Save; leaving the page discards a pending restore or delete
- Every save that changes something snapshots the state it replaced, the same way KeePass does, so a plain edit can be undone too; saving an unchanged form adds nothing. The limits come from the database's own `HistoryMaxItems` / `HistoryMaxSize`

### 🕐 Expiry and Expired Entries

- The bottom bar shows **Expiry time** and the current value; click it for presets: never / now / 1 week / 2 weeks / 1 month / 3 months / 6 months / 1 year / custom (a date-time picker)
- A time in the past makes the entry expired immediately and the value turns gold
- With **Settings → Entry matching → Ignore expired entries** on (the default), expired entries are never matched to a page and never autofilled; they stay in the database view, struck through and marked *Expired*, and remain editable
- Switching expiry off keeps the stored date, the same way KeePass does, so turning it back on can reuse it

### 📁 Group Management

```
📁 Social
  ├── 🔑 Twitter
  ├── 🔑 Facebook
  └── 🔑 Instagram
📁 Work
  ├── 🔑 Company Email
  ├── 🔑 Internal System
  └── 🔑 VPN
📁 Bank
  ├── 🔑 ICBC
  └── 🔑 CMB
```

- Create / rename / delete groups
- Sub-groups live inside the group they belong to: the `+` on a group row opens an indented name field, and every group keeps its own expand/collapse caret
- A KDBX file has exactly one top-level group: it cannot be deleted, and no group can be created beside it, so every new group goes inside another one
- Move entries freely between groups
- Tree-style browsing with expand/collapse

### 🗑 Recycle Bin

- Deleting an entry or a group moves it into the database file's own recycle bin, the one KeePass uses; **Settings → Recycle Bin** switches that off to delete permanently
- The bin row sits under its parent group but appears only while that group is collapsed, the reverse of how real sub-groups show, so it stays out of the way while browsing
- A deleted group can be opened to look inside; a single entry can be restored or dropped from there, and restoring the group itself brings its whole subtree back, into the group it was deleted from (the default group when that one is gone)
- Deleted entries never match pages, never autofill and stay out of the group pickers and search results
- Deleting inside the bin is permanent, and the bin itself can be emptied from its row

### 🔐 OTP Two-Factor Authentication

- Supports the `otpauth://` standard (SHA1 / SHA256 / SHA512, 6-8 digit codes, including Steam format)
- Password list shows a clock icon + plain-text countdown (e.g. `24s`); click to copy the current code
- **Add OTP** in the edit page reveals an `otpauth://` URL field; the trash icon beside it removes the OTP when you save
- OTP is enabled per entry by the presence of the `otp` field: any non-empty value turns it on, and removing the field turns it off
- The seed is written to the entry's lowercase `otp` field as an `otpauth://` URI
- Databases coming from the original Tusk extension keep their `otp` seeds, so those entries show their codes without any extra step

---

## ⌨️ Keyboard Shortcuts

| Shortcut | Command | Description |
|----------|---------|-------------|
| `Ctrl+Shift+Space` | Best-match autofill | Autofill the best-matching entry on the current page |
| *(not assigned by default)* | Open popup | Assign your own at `chrome://extensions/shortcuts` |

> `Ctrl+Shift+Space` is only a suggested default — the browser leaves it unassigned if another extension already uses that key. Shortcuts can be changed at `chrome://extensions/shortcuts`.

---

## 🧠 4-Level URL Matching

An original **4-level URL matching algorithm** that drives both **badge count** and **autofill priority ranking**, ensuring the most relevant entry always ranks first. Levels are checked in order 4 → 3 → 2 → 1; the first hit wins, and the regex fallback is only tried last.

> Expired entries are left out before ranking unless **Settings → Entry matching → Ignore expired entries** is turned off.

### Matching Levels

| Level | Condition | Example | Score |
|:---:|---|---|:---:|
| **4** | Same origin (protocol + host + port) **and** the page's `path + query` starts with the entry's `path + query` (left-to-right, with a boundary check) | `https://a.com/admin` → `https://a.com/admin/login`<br>`https://a.com` → `https://a.com/any` (entry has no path, equivalent to `/`) | **100** |
| **3** | Same origin (protocol + host + port), any path | `https://a.com/admin` → `https://a.com/login` (same origin but the prefix does not hold)<br>`https://a.com/admin` → `https://a.com/administrator` (boundary check) | **75** |
| **2** | Same **registrable domain** (eTLD+1, the label right before the public suffix) **and** same port (**protocol ignored**) | `http://a.com:8080` → `https://a.com:8080/x` (same domain + port, different protocol still matches)<br>`webvpn.fjut.edu.cn` ↔ `fjut.edu.cn` (same institution, matches); `mhsc.bnu.edu.cn` ↔ `fjut.edu.cn` (`edu.cn` is a public suffix, does not match) | **50** |
| **1** | Regular expression fallback (`regex:` prefix) | `regex:login` → `https://evil.com/login` | **25** |
| **0** | No match | `https://evil.com/?u=https://a.com/x` (a domain appearing mid-URL does **not** match) | **0** |

### Matching Flow

```
Page URL  ──→  Level 4: same-origin + path prefix?  ──→  ✅ show first
    │              │
    │              └──→  Level 3: same-origin?  ──→  ✅ second priority
    │                       │
    │                       └──→  Level 2: same registrable domain + port?  ──→  ✅ third priority
    │                                │
    │                                └──→  Level 1: regex?  ──→  ✅ fallback
    │                                         │
    │                                         └──→  Level 0: no match
```

### Badge Count Logic

```
1. Iterate all cached entries, compute the highest match level for each
2. Count entries reaching the highest level
3. Show that number on the extension icon
4. Auto-update on tab switch
```

### Regular Expression Matching

This is **Level 1**, the fallback that only applies when none of the URL-based levels (4–2) match. Prefix the entry URL with `regex:` to use a regular expression:

```
regex:login\..*\.com    →  matches all login.*.com subdomains
regex:10\.0\.\d+\.\d+   →  matches all 10.0.x.x intranet IPs
regex:192\.168\.\d+\.\d+:8080  →  matches a specific subnet and port
```

---

## ⚡ Autofill Engine

### Trigger Methods

| Method | Action | Use Case |
|--------|--------|----------|
| 🖱️ **Popup click** | Open the Keepass Cat popup and click an entry | Most common; browse and choose |
| ⌨️ **Shortcut** | `Ctrl+Shift+Space` | Fast autofill, no mouse (default key) |
| 🔑 **In-page key button** | A small key button appears inside login fields; clicking it lists the matching entries and fills the one you pick (switch: **Settings → In-page fill icon**) | Filling without opening the popup |
| 🔽 **On page load** | Optional (**Settings → Auto-fill on page load → Fill when exactly one entry matches**): fills as soon as the page finishes loading, only when exactly one entry matches and the fields are still empty | Logging in without any click |

### Field Detection Algorithm

Keepass Cat uses a **fillable-field filter** plus **two detection methods** to locate username/password fields on the page.

**Never filled on any path**

A field the page marks as not-our-credentials, or that is obviously not a login input, is never written to:

- `autocomplete="new-password"` (registration and change-password forms) and `autocomplete="one-time-code"` (OTP / 2FA code boxes)
- `type="search"`, `type="number"`, `type="hidden"`, disabled or readonly inputs
- fields whose `name` / `id` looks non-credential (`search`, `query`, `keyword`, `newsletter`, `subscribe`, `comment`, `message`, `captcha`)

**Method 1: Focus (preferred)**
```
Cursor position → detect adjacent inputs → skip hidden/invisible elements → precise targeting
```
- Focus on username field → search forward for the first visible `type="password"` input
- Focus on password field → search backward for the first visible non-password input
- Auto-skip `type="hidden"` and other invisible elements

**Method 2: Global scan (fallback)**
```
Iterate all visible inputs → pair by type → generate username-password pair list
```
- Detect registration forms (two consecutive password fields) and exclude them
- Handle standalone password fields (no username pairing)

**Two-step logins (username-only first step)**

Some login pages show only the username and reveal the password after a **Next** step (e.g. Alibaba Cloud RAM, Google sign-in). When there is no fillable password field on this step, Keepass Cat fills the username instead, and you trigger autofill again once the password appears:

- There must be exactly **one** candidate on the page; two or more candidates means nothing is filled rather than guessing
- The field must be **empty** — text you already typed is never overwritten
- Evidence: `autocomplete="username"` (or a user/login/account/uname/uid naming style) is strong on its own; email-ish evidence (`autocomplete="email"`, `type="email"`, or an email-ish name/id) only counts when a password field exists in the same form — this is what keeps newsletter and contact boxes from being filled

### Iframe Cross-Origin Autofill

```
┌─────────────────────────────────┐
│  Main page (gitee.com)          │
│  ┌───────────────────────────┐  │
│  │  iframe (udesk.cn)         │  │
│  │  [username] [password] [login]  │  │  ← can also autofill!
│  └───────────────────────────┘  │
└─────────────────────────────────┘
```

- Content script injected into **all frames**
- Each frame independently performs **origin security checks**
- Whitelist mechanism for known cross-origin scenarios (e.g. bank websites)

---

## 🤖 External Access (local AI via MCP)

Local AI tools — CodeX, Claude Code, DeepSeek Harness — can read from the vault through a small MCP bridge, configured once in **Settings → External Access** (off by default):

- The bridge (`bridge/keepass-cat-mcp.mjs`, a zero-dependency Node script) runs a loopback WebSocket server; the extension dials out to it (extensions cannot listen on sockets), and the bridge waits briefly for a reconnect instead of failing a call while the MV3 worker recycles
- Pairing is a **one-time code** that expires in 15 minutes: the long-lived token is created on first contact and never appears in the chat you paste the guide into
- Scopes are decided up front: group structure / entry metadata / **current OTP codes** / passwords + notes, each individually switchable, plus an optional group allow-list
- **OTP tools only ever return the current code — the OTP secret is never exposed**
- Token lifetime is 1 hour – 30 days (7 days by default); revoking a client kills its live connection immediately, and an expired token is dropped within 30 seconds
- The page shows the live connection in real time, and a 500-entry audit ring records every request (repeats collapse into a counter; the table shows the newest 20, export for the rest)
- Read-only by design with a configurable rate limit (60/min by default); write methods are reserved for a future version

---

## ☁️ Storage Backends

Keepass Cat opens KeePass databases from your **WebDAV** server or, in Chrome, **straight from disk** — and can create a new local database for you:

| Backend | Type | Description |
|---------|------|-------------|
| 🔗 **WebDAV** | Self-hosted | Supports Jianguoyun and other WebDAV services; scans directories to auto-discover `.kdbx` files, with upload/save support |
| 📄 **Local file** (Chrome only) | Local | Opens one `.kdbx` file on your computer and reads/writes it in place through the File System Access API |

Every WebDAV request is forced to `credentials: 'omit'`, so it **never carries the browser's cookies**. A request can therefore never authenticate as whoever happens to be signed in to the server's web UI in the same browser — the connection always uses the account configured in the extension.

> **Limitation:** servers that only expose WebDAV to an existing web session (for example an SSO/SAML-fronted Nextcloud or ownCloud that does not offer app passwords) are not supported by this path. Use an account with an app password instead.

### Storage Backend Architecture

```
PasswordFileStoreRegistry (registry)
    ├── WebdavFileManager (WebDAV)
    └── LocalFileManager  (local .kdbx, Chrome only — File System Access API)
```

All backends implement the `FileManager` interface and are registered/dispatched via `PasswordFileStoreRegistry`.

### Local file (Chrome only)

A `.kdbx` file on your computer can be used directly — no upload, no copy inside the extension:

- **Pick it once, from the settings page**: Manage databases → Local file → switch it on → *Choose .kdbx file*. The file handle is kept in IndexedDB, so the choice survives restarts.
- **Create one here too**: *New password database* builds a KDBX4 (Argon2) file, optionally with a key file. *Change password* on a row re-encrypts it with a new password and can add, swap or drop its key file.
- **Read and written in place**: saves go back to the same file from the page itself. The MV3 service worker has no File System Access API, so this path never goes through the background.
- **External changes are detected**: before every save the file's SHA-256 is compared with the bytes that were loaded. If another client (KeePass, KeePassXC, a sync tool) changed the file in the meantime, the save is refused instead of overwriting it. Editing the *same* entry in both places is last-writer-wins — KeePass has no field-level merge either.
- **Chrome may ask for the file grant again**: the File System Access API needs a user gesture and every popup is a new document. Chrome normally remembers the grant once you allowed it from the popup; when it does not, the first click in the popup (or the sync button) asks again.
- **Sync button**: local-file databases get a small refresh button above the footer. A click reads the file, updates the list and reports how many entries changed (or that nothing did).
- **Switching the provider off forgets its secrets**: the cached master password and entries are cleared, so turning it back on asks for the password again.

> **Not available in Firefox.** Firefox has no File System Access API — use WebDAV there, or run the extension in Chrome for a local database.

---

## 🔐 Security Design

### Encrypted Storage (cache obfuscation, not a confidentiality boundary)

```
┌──────────────┐   AES-CBC-256    ┌──────────────────┐
│  plaintext    │  ─────────────→  │  chrome.storage   │
│  (passwords/  │  static IV, key  │  (obfuscated)      │
│   entries)    │  in same area    │                    │
└──────────────┘                  └──────────────────┘
```

- `ProtectedMemory` wraps cache writes with Web Crypto **AES-CBC-256** in `chrome.storage.session` / `chrome.storage.local`, using a custom serializer for ArrayBuffers.
- **Important limitation**: the IV is hardcoded and the key is serialized into the same storage area. Anyone who can read the browser profile or extension storage can read the key and decrypt the cache.
- This layer only keeps cached entries from appearing in plain text in memory dumps or storage scans. It is **not** strong encryption against local attackers or code execution. The real confidentiality boundary is always the `.kdbx` file's master password / keyfile.

### Known Risks and Boundaries

- **WebDAV credentials are stored in plain text** in `storage.local` (on disk), not through the cache obfuscation above. Use an app-specific password and never reuse an important account password. Cookies are not sent with WebDAV requests (`credentials: 'omit'`).
- Cache obfuscation offers no protection once the browser profile, an extension page or the machine itself is compromised.
- The local-file backend relies on the File System Access API (Chrome only); use WebDAV on Firefox.
- External access (MCP) is off by default; pairing codes, scope/TTL and revocation are described in the External Access section.

### Two-Tier Memory System

| Tier | Storage | Lifetime | Purpose |
|------|---------|----------|---------|
| **Session tier** | `storage.session` | Browser session | Temporary cache, auto-cleared on session end |
| **Local tier** | `storage.local` | Persistent | "Remember forever" mode, across browser restarts |

### Forget Timer

```
Remember period:  [Never]  [30 min]  [2 h]  [4 h]  [8 h]  [24 h]  [This session]  [Forever]
                  ──────────────────────────────────────────────────────────────────────────→
```

- Auto-clears the master password and cached entries on expiry
- Checks the expiry timer every 2 minutes
- Supports password-expiry and clipboard-expiry notifications

### Security Principles

- 🔒 Master password decrypted only in memory, **never persisted as plaintext**
- 🚫 No sensitive information logged to console
- ✅ Read-only by default; writes back to the KDBX file only on explicit user save
- 🛡️ Origin check: verifies frame-hostname consistency before autofill

### Keyfiles

- Supports all four KeePass keyfile formats: XML (recommended), 32-byte, hex, and hash
- Keyfiles can be combined with a master password or used alone
- Keyfiles are stored in browser local storage; websites and other extensions cannot access them
- Create a key file in the extension (**Settings → Key files → New key file**) or import an existing one; the same list is offered when creating a local database or changing its password

---

## 🏗️ Tech Stack

| Technology | Purpose |
|------------|---------|
| [Vue 3](https://vuejs.org/) (`@vue/compat`) | Popup UI framework |
| [Vite](https://vitejs.dev/) | Build tool |
| [kdbxweb](https://github.com/keeweb/kdbxweb) | KeePass database parsing |
| [Argon2](https://github.com/antelle/argon2-browser) | KDF key derivation |
| [webdav](https://github.com/perry-mitchell/webdav-client) | WebDAV client |
| [Chrome Extensions API](https://developer.chrome.com/docs/extensions/reference/) | Browser extension API |
| GitHub Actions | CI/CD automated build |

---

## 📐 Architecture Overview

```
┌─────────────────────────────────────────────────────┐
│                    Popup (Vue 3)                      │
│  ┌─────────┐ ┌──────────┐ ┌──────────┐ ┌─────────┐ │
│  │ Startup │ │FilePicker│ │  Unlock  │ │ Edit    │ │
│  │         │ │          │ │          │ │         │ │
│  └─────────┘ └──────────┘ └──────────┘ └─────────┘ │
│                        │                             │
│                  UnlockedState                       │
│            (state + clipboard + autofill)            │
├────────────────────────┼─────────────────────────────┤
│               SecureCacheMemory                       │
│          (port bridge popup ↔ background)             │
├────────────────────────┼─────────────────────────────┤
│              Background Service Worker                │
│  ┌──────────────────────────────────────────────┐   │
│  │  ProtectedMemory  │  Settings  │ Badge update │   │
│  │  (AES-CBC)         │  (config)  │ (icon count) │   │
│  │  LocalMemory       │            │ shortcut     │   │
│  │  (persistent)      │            │ session      │   │
│  └──────────────────────────────────────────────┘   │
├────────────────────────┼─────────────────────────────┤
│             Content Script (inject.js)                │
│  ┌──────────────────────────────────────────────┐   │
│  │  field detection │ fillPassword │ origin check │   │
│  │  (focus + global) │ (value + DOM  │ (hostname   │   │
│  │                  │  events)      │  verify)    │   │
│  └──────────────────────────────────────────────┘   │
├────────────────────────┼─────────────────────────────┤
│                    Services                           │
│  ┌──────────┐ ┌────────────┐ ┌──────────────────┐  │
│  │ Keepass  │ │ Keepass    │ │ PasswordFileStore│  │
│  │ Service  │ │ Reference  │ │ Registry (1)     │  │
│  └──────────┘ └────────────┘ └──────────────────┘  │
└─────────────────────────────────────────────────────┘
```

### Data Flow

```
User clicks an entry
    │
    ▼
UnlockedState.autofill(entry)
    │
    ▼
Background: autofill message
    │
    ├──→ inject content script into all frames
    │
    └──→ send fillPassword to each frame
            │
            ├── origin check (hostname match)
            │
            └── filler.fillPassword(user, pass)
                    │
                    ├── Method 1: focus (preferred)
                    │   └── skip hidden elements, find the real password field
                    │
                    └── Method 2: global scan (fallback)
                        └── iterate all visible inputs, pair and fill
```

---

## 🧪 Testing and Verification

Install dependencies (same as CI):

```bash
npm install --legacy-peer-deps
npm run test:e2e:install
```

Build and check:

```bash
# Use Git Bash / Ubuntu; root scripts use POSIX variable assignments
npm run build          # Chrome package
npm run build:ff       # Firefox package
npm run test:e2e       # ci profile: browser smoke tests against extension/ (needs local Edge/Chromium)
npm run test:e2e:full  # all tracked scripts in tests/e2e/ plus legacy .temp/e2e/ ones (local pykeepass + fixed D:\temp vault paths required)
```

CI (`.github/workflows/build.yml`) builds both Chrome and Firefox packages, verifies the outputs exist, then runs `xvfb-run -a npm run test:e2e -- --profile=ci` in the build job. The old `ensure stubs` fallback is gone: a missing build output fails the job instead of producing a fake artifact.

Known noise:

- Build logs warn about duplicate keys in `src/locales/zh-CN.ts` (non-fatal); the Vue 2 compatibility layer is not fully migrated yet.
- Some scripts in `test:e2e:full` still use Windows-only paths and a machine-local Python interpreter, so only the `ci` profile runs in CI.

---

## 🙏 Acknowledgements

- Original project: [subdavis/Tusk](https://github.com/subdavis/Tusk)
- Fork maintained by: [helloworldbugs](https://github.com/helloworldbugs)
- KeePass parsing: [keeweb/kdbxweb](https://github.com/keeweb/kdbxweb)
- Built with [Vue 3](https://vuejs.org/) · [Vite](https://vitejs.dev/) · [Chrome Extensions](https://developer.chrome.com/docs/extensions/)

---

<p align="center">
  <sub>Made with ❤️ by the Keepass Cat community</sub>
</p>
