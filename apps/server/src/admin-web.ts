/**
 * Self-contained admin website assets served by the gateway under /admin.
 * No build step and no external dependencies: everything is first-party so the
 * page works when the gateway is reached directly by server IP.
 */

export const ADMIN_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="robots" content="noindex, nofollow">
  <title>Central Claude Admin</title>
  <link rel="stylesheet" href="/admin/assets/app.css">
</head>
<body>
  <div id="app" class="app">
    <div class="loading">Loading admin console…</div>
  </div>
  <script src="/admin/assets/app.js" defer></script>
</body>
</html>
`;

export const ADMIN_CSS = `:root {
  --bg: #0b1020;
  --bg-soft: #111935;
  --panel: rgba(19, 27, 51, 0.88);
  --panel-2: rgba(26, 36, 66, 0.9);
  --border: rgba(148, 163, 184, 0.18);
  --border-strong: rgba(148, 163, 184, 0.32);
  --text: #e7ecf7;
  --muted: #94a3b8;
  --accent: #818cf8;
  --accent-strong: #6366f1;
  --cyan: #22d3ee;
  --ok: #34d399;
  --warn: #fbbf24;
  --danger: #f87171;
  --radius: 14px;
  --shadow: 0 18px 50px rgba(2, 6, 23, 0.45);
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; min-height: 100%; }
body {
  font-family: var(--sans);
  color: var(--text);
  background:
    radial-gradient(1100px 620px at 12% -10%, rgba(99, 102, 241, 0.28), transparent 60%),
    radial-gradient(900px 540px at 100% 0%, rgba(34, 211, 238, 0.16), transparent 55%),
    var(--bg);
  -webkit-font-smoothing: antialiased;
}
button, input, select { font: inherit; color: inherit; }
a { color: var(--cyan); }
.app { max-width: 1180px; margin: 0 auto; padding: 26px 20px 64px; }
.loading { padding: 80px 0; text-align: center; color: var(--muted); }

/* ---- auth screens ------------------------------------------------------- */
.auth-wrap { min-height: 78vh; display: flex; align-items: center; justify-content: center; }
.auth-card {
  width: 100%; max-width: 430px; background: var(--panel); border: 1px solid var(--border);
  border-radius: 20px; padding: 34px 32px; box-shadow: var(--shadow);
  backdrop-filter: blur(14px);
}
.brand { display: flex; align-items: center; gap: 12px; margin-bottom: 22px; }
.brand-mark {
  width: 40px; height: 40px; border-radius: 12px; flex: 0 0 auto;
  background: linear-gradient(135deg, var(--accent-strong), var(--cyan));
  display: grid; place-items: center; font-weight: 800; font-size: 18px; color: #07101f;
}
.brand-name { font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
.brand-sub { font-size: 12px; color: var(--muted); margin-top: 2px; }
.auth-title { font-size: 21px; margin: 0 0 6px; letter-spacing: -0.01em; }
.auth-text { color: var(--muted); font-size: 13.5px; line-height: 1.55; margin: 0 0 20px; }
.field { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
.field label { font-size: 12.5px; color: var(--muted); font-weight: 600; letter-spacing: 0.02em; }
.input {
  width: 100%; padding: 10px 12px; border-radius: 10px; border: 1px solid var(--border-strong);
  background: rgba(7, 12, 27, 0.72); outline: none; transition: border-color 0.15s, box-shadow 0.15s;
}
.input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px rgba(129, 140, 248, 0.2); }
.input::placeholder { color: #64748b; }
.hint { font-size: 12px; color: var(--muted); }
.error-text { color: var(--danger); font-size: 13px; margin-top: 10px; }
.ok-text { color: var(--ok); font-size: 13px; }

/* ---- buttons ------------------------------------------------------------ */
.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border: 1px solid var(--border-strong); background: rgba(148, 163, 184, 0.08);
  color: var(--text); border-radius: 10px; padding: 8px 14px; font-size: 13.5px; font-weight: 600;
  cursor: pointer; transition: background 0.15s, border-color 0.15s, transform 0.05s;
  text-decoration: none; white-space: nowrap;
}
.btn:hover { background: rgba(148, 163, 184, 0.16); }
.btn:active { transform: translateY(1px); }
.btn:disabled { opacity: 0.55; cursor: not-allowed; }
.btn-primary { background: linear-gradient(135deg, var(--accent-strong), #4f46e5); border-color: transparent; color: #fff; }
.btn-primary:hover { background: linear-gradient(135deg, #747df9, #5b54ea); }
.btn-danger { border-color: rgba(248, 113, 113, 0.4); color: #fecaca; background: rgba(248, 113, 113, 0.12); }
.btn-danger:hover { background: rgba(248, 113, 113, 0.22); }
.btn-block { width: 100%; padding: 11px 14px; }
.btn-sm { padding: 5px 9px; font-size: 12px; border-radius: 8px; }

/* ---- layout ------------------------------------------------------------- */
.topbar { display: flex; align-items: center; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-bottom: 22px; }
.topbar-left { display: flex; align-items: center; gap: 12px; }
.topbar-right { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.who { font-size: 12.5px; color: var(--muted); }
.who strong { color: var(--text); font-weight: 600; }
.section { margin-top: 22px; }
.section-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin-bottom: 12px; flex-wrap: wrap; }
.section-title { font-size: 15px; font-weight: 700; margin: 0; letter-spacing: 0.01em; }
.panel { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); }
.panel-pad { padding: 18px; }
.banner {
  display: flex; align-items: flex-start; justify-content: space-between; gap: 12px;
  padding: 11px 14px; border-radius: 12px; margin-bottom: 14px; font-size: 13.5px; line-height: 1.45;
}
.banner-error { background: rgba(248, 113, 113, 0.13); border: 1px solid rgba(248, 113, 113, 0.35); color: #fecaca; }
.banner-ok { background: rgba(52, 211, 153, 0.12); border: 1px solid rgba(52, 211, 153, 0.32); color: #a7f3d0; }
.banner-info { background: rgba(129, 140, 248, 0.12); border: 1px solid rgba(129, 140, 248, 0.32); color: #c7d2fe; }
.banner-close { background: none; border: none; color: inherit; cursor: pointer; font-size: 17px; line-height: 1; padding: 0 2px; opacity: 0.75; }

/* ---- stat cards --------------------------------------------------------- */
.stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 12px; }
.stat { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); padding: 15px 16px; }
.stat-label { font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.08em; color: var(--muted); font-weight: 700; }
.stat-value { font-size: 24px; font-weight: 750; margin-top: 6px; letter-spacing: -0.02em; }
.stat-sub { font-size: 12px; color: var(--muted); margin-top: 4px; }

/* ---- tables ------------------------------------------------------------- */
.table-wrap { overflow-x: auto; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th {
  text-align: left; font-size: 11px; letter-spacing: 0.07em; text-transform: uppercase;
  color: var(--muted); font-weight: 700; padding: 11px 12px; border-bottom: 1px solid var(--border);
  white-space: nowrap;
}
td { padding: 11px 12px; border-bottom: 1px solid rgba(148, 163, 184, 0.1); vertical-align: middle; }
tr:last-child td { border-bottom: none; }
tbody tr:hover { background: rgba(148, 163, 184, 0.05); }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.mono { font-family: var(--mono); font-size: 12px; }
.muted { color: var(--muted); }
.nowrap { white-space: nowrap; }
.empty { padding: 20px 12px; text-align: center; color: var(--muted); font-size: 13px; }

/* ---- badges / pills ----------------------------------------------------- */
.badge {
  display: inline-flex; align-items: center; gap: 5px; padding: 2px 8px; border-radius: 999px;
  font-size: 11px; font-weight: 700; letter-spacing: 0.03em; white-space: nowrap;
  border: 1px solid transparent;
}
.badge-ok { background: rgba(52, 211, 153, 0.13); color: #6ee7b7; border-color: rgba(52, 211, 153, 0.3); }
.badge-warn { background: rgba(251, 191, 36, 0.13); color: #fcd34d; border-color: rgba(251, 191, 36, 0.32); }
.badge-danger { background: rgba(248, 113, 113, 0.14); color: #fca5a5; border-color: rgba(248, 113, 113, 0.34); }
.badge-info { background: rgba(129, 140, 248, 0.15); color: #c7d2fe; border-color: rgba(129, 140, 248, 0.35); }
.badge-muted { background: rgba(148, 163, 184, 0.12); color: #cbd5e1; border-color: rgba(148, 163, 184, 0.25); }

/* ---- forms -------------------------------------------------------------- */
.form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; align-items: end; }
.form-grid .field { margin-bottom: 0; }
.inline-form { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
.actions { display: flex; gap: 6px; flex-wrap: wrap; }
.legend { font-size: 12px; color: var(--muted); line-height: 1.5; margin-top: 8px; }
.split { display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 16px; }
@media (max-width: 900px) {
  .split { grid-template-columns: 1fr; }
  .auth-card { padding: 26px 22px; }
}
.detail-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 14px; flex-wrap: wrap; margin-bottom: 14px; }
.detail-title { font-size: 22px; font-weight: 750; margin: 0; letter-spacing: -0.02em; }
.detail-sub { color: var(--muted); font-size: 13px; margin-top: 4px; }
.pill-row { display: flex; gap: 6px; flex-wrap: wrap; }
.pill { border: 1px solid var(--border-strong); background: transparent; color: var(--muted); border-radius: 999px; padding: 4px 11px; font-size: 12px; cursor: pointer; font-weight: 600; }
.pill-active { background: rgba(129, 140, 248, 0.18); border-color: rgba(129, 140, 248, 0.55); color: #e0e7ff; }
.note { font-size: 12.5px; color: var(--muted); line-height: 1.55; }
.note strong { color: var(--text); }
.device-id { font-family: var(--mono); font-size: 11.5px; color: var(--muted); }
.stack { display: flex; flex-direction: column; gap: 14px; }
.submit-row { margin-top: 6px; }
.note-top { margin-top: 12px; }
.gap-left { margin-left: 6px; }
.strong { font-weight: 650; }
.semi { font-weight: 600; }
.input-narrow { max-width: 280px; }
`;

export const ADMIN_JS = `(function () {
  "use strict";

  var app = document.getElementById("app");
  var DAY_MS = 86400000;

  var state = {
    view: "loading",
    status: null,
    me: null,
    overview: null,
    detail: null,
    detailDays: 30,
    busy: false,
    error: null,
    notice: null
  };

  var loginDraft = { username: "", password: "" };
  var setupDraft = { setupToken: "", username: "", displayName: "", password: "", confirm: "" };
  var createDraft = { username: "", displayName: "", password: "", role: "user" };
  var detailPassword = "";

  // ---- DOM helpers (build nodes with textContent, never markup) ----------
  function h(tag, attrs) {
    var node = document.createElement(tag);
    var lateValue;
    if (attrs) {
      Object.keys(attrs).forEach(function (key) {
        var value = attrs[key];
        if (value === undefined || value === null || value === false) return;
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = String(value);
        else if (key === "value") lateValue = value;
        else if (key.indexOf("on") === 0 && typeof value === "function") {
          node.addEventListener(key.slice(2), value);
        } else if (value === true) node.setAttribute(key, "");
        else node.setAttribute(key, String(value));
      });
    }
    for (var i = 2; i < arguments.length; i++) {
      var children = Array.isArray(arguments[i]) ? arguments[i] : [arguments[i]];
      children.forEach(function (child) {
        if (child === undefined || child === null || child === false) return;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      });
    }
    if (lateValue !== undefined) node.value = String(lateValue);
    return node;
  }

  function fmtInt(value) {
    var n = Number(value || 0);
    return isFinite(n) ? n.toLocaleString() : "0";
  }

  function fmtCost(value) {
    var n = Number(value || 0);
    if (!isFinite(n) || n === 0) return "$0.00";
    if (n < 0.01) return "$" + n.toFixed(6);
    return "$" + n.toFixed(4);
  }

  function fmtDate(value) {
    if (!value) return "—";
    var d = new Date(value);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString();
  }

  function fmtDay(value) {
    if (!value) return "—";
    return value;
  }

  function shortId(id) {
    return typeof id === "string" ? id.slice(0, 8) : "";
  }

  function clearMessages() {
    state.error = null;
    state.notice = null;
  }

  function api(method, path, body) {
    var opts = { method: method, credentials: "same-origin", headers: { accept: "application/json" } };
    if (body !== undefined) {
      opts.headers["content-type"] = "application/json";
      opts.body = JSON.stringify(body);
    }
    return fetch(path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          var err = new Error((data && data.error && data.error.message) || ("Request failed (HTTP " + res.status + ")"));
          err.status = res.status;
          err.code = data && data.error ? data.error.code : undefined;
          throw err;
        }
        return data;
      });
    });
  }

  // ---- actions ------------------------------------------------------------
  function refreshOverview() {
    state.busy = true;
    render();
    return api("GET", "/admin/api/overview").then(function (data) {
      state.overview = data;
      state.me = data.me || state.me;
      state.view = "dashboard";
      state.busy = false;
      render();
    }).catch(function (err) {
      state.busy = false;
      if (err.status === 401) {
        state.me = null;
        state.view = "login";
      } else {
        state.error = err.message;
      }
      render();
    });
  }

  function loadDetail(accountId, days) {
    clearMessages();
    state.busy = true;
    render();
    return api("GET", "/admin/api/accounts/" + encodeURIComponent(accountId) + "?days=" + encodeURIComponent(days || state.detailDays)).then(function (data) {
      state.detail = data;
      state.detailDays = (data.usage && data.usage.range && data.usage.range.days) || days || 30;
      state.view = "detail";
      state.busy = false;
      render();
    }).catch(function (err) {
      state.busy = false;
      state.error = err.message;
      render();
    });
  }

  function doLogin(event) {
    if (event) event.preventDefault();
    clearMessages();
    if (!loginDraft.username.trim() || !loginDraft.password) {
      state.error = "Enter your username and password.";
      render();
      return;
    }
    state.busy = true;
    render();
    api("POST", "/admin/api/login", { username: loginDraft.username.trim(), password: loginDraft.password }).then(function (data) {
      state.me = data.account;
      loginDraft = { username: "", password: "" };
      state.busy = false;
      return refreshOverview();
    }).catch(function (err) {
      state.busy = false;
      state.error = err.message;
      render();
    });
  }

  function doSetup(event) {
    if (event) event.preventDefault();
    clearMessages();
    if (!setupDraft.username.trim() || setupDraft.password.length < 10) {
      state.error = "Choose a username and a password of at least 10 characters.";
      render();
      return;
    }
    if (setupDraft.password !== setupDraft.confirm) {
      state.error = "Passwords do not match.";
      render();
      return;
    }
    var body = {
      username: setupDraft.username.trim(),
      password: setupDraft.password,
      displayName: setupDraft.displayName.trim() || setupDraft.username.trim()
    };
    if (state.status && state.status.setupTokenRequired) body.setupToken = setupDraft.setupToken;
    state.busy = true;
    render();
    api("POST", "/admin/api/setup", body).then(function (data) {
      state.me = data.account;
      setupDraft = { setupToken: "", username: "", displayName: "", password: "", confirm: "" };
      state.busy = false;
      state.notice = "Admin account created. You are signed in.";
      return refreshOverview();
    }).catch(function (err) {
      state.busy = false;
      state.error = err.message;
      render();
    });
  }

  function doLogout() {
    api("POST", "/admin/api/logout", {}).catch(function () { return {}; }).then(function () {
      state.me = null;
      state.overview = null;
      state.detail = null;
      state.view = "login";
      clearMessages();
      render();
    });
  }

  function createAccount(event) {
    if (event) event.preventDefault();
    clearMessages();
    var body = {
      username: createDraft.username.trim(),
      password: createDraft.password,
      displayName: createDraft.displayName.trim() || createDraft.username.trim(),
      role: createDraft.role
    };
    if (!body.username || !body.password) {
      state.error = "Username and password are required.";
      render();
      return;
    }
    state.busy = true;
    render();
    api("POST", "/admin/api/accounts", body).then(function (data) {
      createDraft = { username: "", displayName: "", password: "", role: "user" };
      state.notice = "Account created: " + data.account.username;
      state.busy = false;
      return refreshOverview();
    }).catch(function (err) {
      state.busy = false;
      state.error = err.message;
      render();
    });
  }

  function accountAction(accountId, action) {
    clearMessages();
    state.busy = true;
    render();
    api("POST", "/admin/api/accounts/" + encodeURIComponent(accountId) + "/" + action, {}).then(function () {
      state.notice = action === "disable" ? "Account disabled and its devices were revoked." : "Account enabled.";
      state.busy = false;
      return refreshOverview();
    }).catch(function (err) {
      state.busy = false;
      state.error = err.message;
      render();
    });
  }

  function resetPassword(accountId) {
    clearMessages();
    if (detailPassword.length < 10) {
      state.error = "New password must be at least 10 characters.";
      render();
      return;
    }
    var password = detailPassword;
    state.busy = true;
    render();
    api("POST", "/admin/api/accounts/" + encodeURIComponent(accountId) + "/password", { password: password }).then(function () {
      detailPassword = "";
      state.notice = "Password updated. Other admin sessions for this account were signed out.";
      state.busy = false;
      return loadDetail(accountId, state.detailDays);
    }).catch(function (err) {
      state.busy = false;
      state.error = err.message;
      render();
    });
  }

  function revokeDevice(deviceId) {
    clearMessages();
    state.busy = true;
    render();
    api("POST", "/admin/api/devices/" + encodeURIComponent(deviceId) + "/revoke", {}).then(function () {
      state.notice = "Device revoked.";
      state.busy = false;
      if (state.view === "detail" && state.detail && state.detail.account) {
        return loadDetail(state.detail.account.id, state.detailDays).then(function () {
          return api("GET", "/admin/api/overview").then(function (data) { state.overview = data; });
        });
      }
      return refreshOverview();
    }).catch(function (err) {
      state.busy = false;
      state.error = err.message;
      render();
    });
  }

  // ---- shared render helpers ----------------------------------------------
  function brand() {
    return h("div", { class: "brand" }, [
      h("div", { class: "brand-mark", text: "C" }),
      h("div", null, [
        h("div", { class: "brand-name", text: "Central Claude" }),
        h("div", { class: "brand-sub", text: "Server admin console" })
      ])
    ]);
  }

  function banners() {
    var nodes = [];
    if (state.error) {
      nodes.push(h("div", { class: "banner banner-error" }, [
        h("span", { text: state.error }),
        h("button", { class: "banner-close", title: "Dismiss", onclick: function () { state.error = null; render(); } }, "×")
      ]));
    }
    if (state.notice) {
      nodes.push(h("div", { class: "banner banner-ok" }, [
        h("span", { text: state.notice }),
        h("button", { class: "banner-close", title: "Dismiss", onclick: function () { state.notice = null; render(); } }, "×")
      ]));
    }
    return nodes;
  }

  function field(labelText, inputNode, hint) {
    return h("div", { class: "field" }, [
      h("label", { text: labelText }),
      inputNode,
      hint ? h("div", { class: "hint", text: hint }) : null
    ]);
  }

  function textInput(id, type, value, placeholder, onInput, autocomplete) {
    return h("input", {
      id: id, class: "input", type: type, value: value || "", placeholder: placeholder || "",
      autocomplete: autocomplete || "off", spellcheck: "false",
      oninput: function (e) { onInput(e.target.value); }
    });
  }

  // ---- auth views ---------------------------------------------------------
  function renderLogin() {
    return h("div", { class: "auth-wrap" }, [
      h("div", { class: "auth-card" }, [
        brand(),
        h("h1", { class: "auth-title", text: "Admin sign in" }),
        h("p", { class: "auth-text", text: "Manage accounts, devices, and Claude token usage for this Central Claude server." }),
        h("form", { onsubmit: doLogin }, [
          field("Username", textInput("login-username", "text", loginDraft.username, "admin", function (v) { loginDraft.username = v; }, "username")),
          field("Password", textInput("login-password", "password", loginDraft.password, "Your password", function (v) { loginDraft.password = v; }, "current-password")),
          h("div", { class: "submit-row" }, [
            h("button", { class: "btn btn-primary btn-block", type: "submit", disabled: state.busy }, state.busy ? "Signing in…" : "Sign in")
          ])
        ]),
        state.error ? h("div", { class: "error-text", text: state.error }) : null,
        h("div", { class: "legend", text: "Access is limited to accounts with the admin role. Contact the server owner if you need access." })
      ])
    ]);
  }

  function renderSetup() {
    var tokenRequired = !!(state.status && state.status.setupTokenRequired);
    return h("div", { class: "auth-wrap" }, [
      h("div", { class: "auth-card" }, [
        brand(),
        h("h1", { class: "auth-title", text: "Create the first admin account" }),
        h("p", { class: "auth-text", text: "No accounts exist yet. Create the administrator account for this server, then add accounts for your users." }),
        h("form", { onsubmit: doSetup }, [
          tokenRequired ? field("Setup token (CCP_OWNER_TOKEN)", textInput("setup-token", "password", setupDraft.setupToken, "Owner token from the server environment", function (v) { setupDraft.setupToken = v; }, "off")) : null,
          field("Username", textInput("setup-username", "text", setupDraft.username, "admin", function (v) { setupDraft.username = v; }, "username"), "3–32 characters: letters, numbers, dot, underscore, hyphen."),
          field("Display name", textInput("setup-display", "text", setupDraft.displayName, "Server Owner (optional)", function (v) { setupDraft.displayName = v; }, "name")),
          field("Password", textInput("setup-password", "password", setupDraft.password, "At least 10 characters", function (v) { setupDraft.password = v; }, "new-password")),
          field("Confirm password", textInput("setup-confirm", "password", setupDraft.confirm, "Repeat the password", function (v) { setupDraft.confirm = v; }, "new-password")),
          h("div", { class: "submit-row" }, [
            h("button", { class: "btn btn-primary btn-block", type: "submit", disabled: state.busy }, state.busy ? "Creating…" : "Create admin account")
          ])
        ]),
        state.error ? h("div", { class: "error-text", text: state.error }) : null,
        h("div", { class: "legend", text: tokenRequired ? "The setup token is your CCP_OWNER_TOKEN. It is used once to prove you control the server and is never stored by this page." : "Setup is allowed without a token only because the gateway has no CCP_OWNER_TOKEN configured and this request comes from the server itself (loopback)." })
      ])
    ]);
  }

  // ---- dashboard ----------------------------------------------------------
  function stat(label, value, sub) {
    return h("div", { class: "stat" }, [
      h("div", { class: "stat-label", text: label }),
      h("div", { class: "stat-value", text: value }),
      sub ? h("div", { class: "stat-sub", text: sub }) : null
    ]);
  }

  function usageSummaryCells(usage) {
    var u = usage || {};
    return [
      h("td", { class: "num", text: fmtInt(u.turns), title: fmtInt(u.estimatedTurns) + " estimated" }),
      h("td", { class: "num", text: fmtInt(u.inputTokens) }),
      h("td", { class: "num", text: fmtInt(u.outputTokens) }),
      h("td", { class: "num", text: fmtInt(u.cacheReadTokens) }),
      h("td", { class: "num", title: "Input + output + cache write + cache read" }, fmtInt(u.totalTokens)),
      h("td", { class: "num", text: fmtCost(u.costUsd) })
    ];
  }

  function usageHeaderRow() {
    return h("tr", null, [
      h("th", { class: "num", text: "Turns" }),
      h("th", { class: "num", text: "Input" }),
      h("th", { class: "num", text: "Output" }),
      h("th", { class: "num", text: "Cache read" }),
      h("th", { class: "num", text: "Total tokens" }),
      h("th", { class: "num", text: "Cost (USD)" })
    ]);
  }

  function renderCreateAccount() {
    return h("section", { class: "panel panel-pad" }, [
      h("div", { class: "section-head" }, [
        h("h2", { class: "section-title", text: "Create account" }),
        h("span", { class: "hint", text: "Users sign in from the VS Code extension with this username and password." })
      ]),
      h("form", { class: "form-grid", onsubmit: createAccount }, [
        field("Username", textInput("create-username", "text", createDraft.username, "alice", function (v) { createDraft.username = v; }, "off")),
        field("Display name", textInput("create-display", "text", createDraft.displayName, "Alice (optional)", function (v) { createDraft.displayName = v; }, "off")),
        field("Password", textInput("create-password", "password", createDraft.password, "At least 10 characters", function (v) { createDraft.password = v; }, "new-password")),
        field("Role", h("select", {
          class: "input", value: createDraft.role,
          onchange: function (e) { createDraft.role = e.target.value; }
        }, [
          h("option", { value: "user", text: "User" }),
          h("option", { value: "admin", text: "Admin" })
        ])),
        h("div", null, [
          h("button", { class: "btn btn-primary btn-block", type: "submit", disabled: state.busy }, "Create account")
        ])
      ])
    ]);
  }

  function renderAccountsTable(accounts) {
    if (!accounts || accounts.length === 0) {
      return h("div", { class: "empty", text: "No accounts yet. Create the first account above." });
    }
    var rows = accounts.map(function (a) {
      var disabled = !!a.disabledAt;
      var actions = [
        h("button", { class: "btn btn-sm", onclick: function () { loadDetail(a.id, state.detailDays); } }, "View usage")
      ];
      if (a.role === "admin" && state.me && a.id === state.me.id) {
        actions.push(h("span", { class: "hint", text: "current account" }));
      } else if (disabled) {
        actions.push(h("button", { class: "btn btn-sm", onclick: function () { accountAction(a.id, "enable"); } }, "Enable"));
      } else {
        actions.push(h("button", { class: "btn btn-sm btn-danger", onclick: function () { accountAction(a.id, "disable"); } }, "Disable"));
      }
      return h("tr", null, [
        h("td", null, [
          h("div", { class: "strong", text: a.displayName }),
          h("div", { class: "mono muted" }, "@" + a.username)
        ]),
        h("td", null, [
          a.role === "admin" ? h("span", { class: "badge badge-info", text: "admin" }) : h("span", { class: "badge badge-muted", text: "user" })
        ]),
        h("td", null, [
          disabled ? h("span", { class: "badge badge-danger", text: "disabled" }) : h("span", { class: "badge badge-ok", text: "active" })
        ]),
        h("td", { class: "nowrap" }, [
          fmtInt(a.deviceCount) + " total · " + fmtInt(a.activeDeviceCount) + " active",
          a.activeDeviceCount ? h("span", { class: "badge badge-ok gap-left", text: "online" }) : null
        ]),
        h("td", { class: "num", text: fmtInt(a.sessionCount) }),
        usageSummaryCells(a.usage)[0],
        usageSummaryCells(a.usage)[1],
        usageSummaryCells(a.usage)[4],
        usageSummaryCells(a.usage)[5],
        h("td", { class: "nowrap muted", text: a.lastLoginAt ? fmtDate(a.lastLoginAt) : "never" }),
        h("td", null, h("div", { class: "actions" }, actions))
      ]);
    });
    return h("div", { class: "table-wrap" }, [
      h("table", null, [
        h("thead", null, h("tr", null, [
          h("th", { text: "Account" }),
          h("th", { text: "Role" }),
          h("th", { text: "Status" }),
          h("th", { text: "Devices" }),
          h("th", { class: "num", text: "Sessions" }),
          h("th", { class: "num", text: "Turns" }),
          h("th", { class: "num", text: "Input" }),
          h("th", { class: "num", text: "Total tokens" }),
          h("th", { class: "num", text: "Cost (USD)" }),
          h("th", { text: "Last login" }),
          h("th", { text: "Actions" })
        ])),
        h("tbody", null, rows)
      ])
    ]);
  }

  function renderAudit(events) {
    if (!events || events.length === 0) return h("div", { class: "empty", text: "No audit events yet." });
    return h("div", { class: "table-wrap" }, [
      h("table", null, [
        h("thead", null, h("tr", null, [
          h("th", { text: "Time" }),
          h("th", { text: "Actor" }),
          h("th", { text: "Action" }),
          h("th", { text: "Outcome" }),
          h("th", { text: "Resource" })
        ])),
        h("tbody", null, events.map(function (e) {
          var badgeClass = e.outcome === "allowed" ? "badge-ok" : e.outcome === "denied" ? "badge-danger" : "badge-warn";
          return h("tr", null, [
            h("td", { class: "nowrap muted", text: fmtDate(e.timestamp) }),
            h("td", { class: "mono", text: e.actorType + ":" + shortId(e.actorId) }),
            h("td", { class: "mono", text: e.action }),
            h("td", null, h("span", { class: "badge " + badgeClass, text: e.outcome })),
            h("td", { class: "mono muted", text: e.resourceType + ":" + shortId(e.resourceId) })
          ]);
        }))
      ])
    ]);
  }

  function renderDashboard() {
    var o = state.overview || { totals: {}, accounts: [], recentAudit: [] };
    var t = o.totals || {};
    var usage = t.usage || {};
    var accounts = o.accounts || [];
    return h("div", null, [
      banners(),
      h("div", { class: "stats" }, [
        stat("Accounts", fmtInt(t.accounts), fmtInt(t.activeAccounts) + " active"),
        stat("Devices", fmtInt(t.devices), fmtInt(t.connectedDevices) + " online now"),
        stat("Sessions", fmtInt(t.sessions), "all time"),
        stat("Turns", fmtInt(usage.turns), usage.estimatedTurns ? fmtInt(usage.estimatedTurns) + " estimated" : "reported by CLI"),
        stat("Total tokens", fmtInt(usage.totalTokens), "input + output + cache"),
        stat("Usage cost", fmtCost(usage.costUsd), "reported by Claude CLI")
      ]),
      h("div", { class: "section" }, renderCreateAccount()),
      h("section", { class: "section" }, [
        h("div", { class: "section-head" }, [
          h("h2", { class: "section-title", text: "Accounts" }),
          h("span", { class: "hint", text: "Select “View usage” for per-account tokens, devices, and sessions." })
        ]),
        h("div", { class: "panel" }, renderAccountsTable(accounts)),
        h("div", { class: "legend", text: "Token totals combine input, output, cache write, and cache read tokens. Turns marked “estimated” are rough estimates (~4 characters per token) recorded only when the Claude CLI did not report usage for that turn." })
      ]),
      h("section", { class: "section" }, [
        h("div", { class: "section-head" }, [
          h("h2", { class: "section-title", text: "Recent activity" }),
          h("span", { class: "hint", text: "Latest audit events (secrets are never recorded)." })
        ]),
        h("div", { class: "panel" }, renderAudit(o.recentAudit || []))
      ])
    ]);
  }

  // ---- account detail -----------------------------------------------------
  function usageCards(u) {
    u = u || {};
    return h("div", { class: "stats" }, [
      stat("Turns", fmtInt(u.turns), u.estimatedTurns ? fmtInt(u.estimatedTurns) + " estimated" : "reported by CLI"),
      stat("Input tokens", fmtInt(u.inputTokens), null),
      stat("Output tokens", fmtInt(u.outputTokens), null),
      stat("Cache write", fmtInt(u.cacheCreationTokens), "cache creation"),
      stat("Cache read", fmtInt(u.cacheReadTokens), null),
      stat("Total tokens", fmtInt(u.totalTokens), null),
      stat("Cost (USD)", fmtCost(u.costUsd), "total_cost_usd from CLI")
    ]);
  }

  function usageTableRows(rows, keyField) {
    if (!rows || rows.length === 0) {
      return [h("tr", null, h("td", { class: "empty", colspan: "8", text: "No usage recorded in this range." }))];
    }
    return rows.map(function (row) {
      return h("tr", null, [
        h("td", { class: "mono", text: String(row[keyField] || "unknown") }),
        h("td", { class: "num", text: fmtInt(row.turns) }),
        h("td", { class: "num", text: fmtInt(row.inputTokens) }),
        h("td", { class: "num", text: fmtInt(row.outputTokens) }),
        h("td", { class: "num", text: fmtInt(row.cacheCreationTokens) }),
        h("td", { class: "num", text: fmtInt(row.cacheReadTokens) }),
        h("td", { class: "num", text: fmtInt(row.totalTokens) }),
        h("td", { class: "num", text: fmtCost(row.costUsd) })
      ]);
    });
  }

  function usageTable(rows, keyField, keyTitle) {
    return h("div", { class: "table-wrap" }, [
      h("table", null, [
        h("thead", null, h("tr", null, [
          h("th", { text: keyTitle }),
          h("th", { class: "num", text: "Turns" }),
          h("th", { class: "num", text: "Input" }),
          h("th", { class: "num", text: "Output" }),
          h("th", { class: "num", text: "Cache write" }),
          h("th", { class: "num", text: "Cache read" }),
          h("th", { class: "num", text: "Total tokens" }),
          h("th", { class: "num", text: "Cost (USD)" })
        ])),
        h("tbody", null, usageTableRows(rows, keyField))
      ])
    ]);
  }

  function renderDetail() {
    var d = state.detail;
    if (!d) return h("div", { class: "empty", text: "Loading account…" });
    var a = d.account;
    var usage = d.usage || {};
    var range = usage.range || {};
    var allTime = usage.allTime || {};
    var rangeTotals = range.totals || {};
    var devices = d.devices || [];
    var sessions = d.sessions || [];
    var recent = usage.recent || [];
    var days = state.detailDays;

    var deviceRows = devices.length === 0
      ? [h("tr", null, h("td", { class: "empty", colspan: "6", text: "No devices have signed in to this account." }))]
      : devices.map(function (dev) {
          var statusBadge;
          if (dev.revokedAt) statusBadge = h("span", { class: "badge badge-danger", text: "revoked" });
          else if (dev.connected) statusBadge = h("span", { class: "badge badge-ok", text: "connected" });
          else statusBadge = h("span", { class: "badge badge-muted", text: "not connected" });
          return h("tr", null, [
            h("td", null, [
              h("div", { class: "semi", text: dev.displayName }),
              h("div", { class: "device-id", text: dev.id })
            ]),
            h("td", { text: dev.platform }),
            h("td", null, statusBadge),
            h("td", { class: "nowrap muted", text: dev.lastSeenAt ? fmtDate(dev.lastSeenAt) : "never" }),
            h("td", { class: "nowrap muted", text: fmtDate(dev.createdAt) }),
            h("td", null, dev.revokedAt
              ? h("span", { class: "hint", text: "revoked " + fmtDate(dev.revokedAt) })
              : h("button", { class: "btn btn-sm btn-danger", disabled: state.busy, onclick: function () { revokeDevice(dev.id); } }, "Revoke"))
          ]);
        });

    var sessionRows = sessions.length === 0
      ? [h("tr", null, h("td", { class: "empty", colspan: "4", text: "No sessions recorded for this account." }))]
      : sessions.slice(0, 25).map(function (s) {
          return h("tr", null, [
            h("td", null, [
              h("div", { text: s.title || shortId(s.id) }),
              h("div", { class: "device-id", text: s.id })
            ]),
            h("td", null, h("span", { class: "badge badge-muted", text: s.state })),
            h("td", { class: "nowrap muted", text: fmtDate(s.createdAt) }),
            h("td", { class: "nowrap muted", text: fmtDate(s.updatedAt) })
          ]);
        });

    var recentRows = recent.length === 0
      ? [h("tr", null, h("td", { class: "empty", colspan: "8", text: "No usage events yet. Usage is recorded when Claude finishes a turn." }))]
      : recent.map(function (ev) {
          return h("tr", null, [
            h("td", { class: "nowrap muted", text: fmtDate(ev.createdAt) }),
            h("td", { class: "mono", text: ev.model || "unknown" }),
            h("td", { class: "num", text: fmtInt(ev.inputTokens) }),
            h("td", { class: "num", text: fmtInt(ev.outputTokens) }),
            h("td", { class: "num", text: fmtInt(ev.cacheReadTokens) }),
            h("td", { class: "num", text: fmtInt(ev.totalTokens) }),
            h("td", { class: "num", text: ev.costUsd === null ? "—" : fmtCost(ev.costUsd) }),
            h("td", null, ev.estimated
              ? h("span", { class: "badge badge-warn", text: "estimated" })
              : h("span", { class: "badge badge-ok", text: ev.source || "reported" }))
          ]);
        });

    var daysButtons = [7, 30, 90, 365].map(function (n) {
      return h("button", {
        class: "pill " + (days === n ? "pill-active" : ""),
        onclick: function () { loadDetail(a.id, n); }
      }, n + "d");
    });

    var disabled = !!a.disabledAt;
    var isSelf = state.me && state.me.id === a.id;

    return h("div", null, [
      banners(),
      h("div", { class: "section-head" }, [
        h("button", { class: "btn", onclick: function () { clearMessages(); refreshOverview(); } }, "← All accounts"),
        h("div", { class: "actions" }, [
          h("button", { class: "btn", disabled: state.busy, onclick: function () { loadDetail(a.id, state.detailDays); } }, "Refresh"),
          !isSelf && !disabled ? h("button", { class: "btn btn-danger", disabled: state.busy, onclick: function () { accountAction(a.id, "disable"); } }, "Disable account") : null,
          !isSelf && disabled ? h("button", { class: "btn btn-primary", disabled: state.busy, onclick: function () { accountAction(a.id, "enable"); } }, "Enable account") : null
        ])
      ]),
      h("div", { class: "panel panel-pad" }, [
        h("div", { class: "detail-head" }, [
          h("div", null, [
            h("h1", { class: "detail-title", text: a.displayName }),
            h("div", { class: "detail-sub" }, [
              "@" + a.username + " · " + a.role + " · created " + fmtDate(a.createdAt) + " · last login " + (a.lastLoginAt ? fmtDate(a.lastLoginAt) : "never")
            ])
          ]),
          h("div", { class: "pill-row" }, [
            disabled ? h("span", { class: "badge badge-danger", text: "disabled" }) : h("span", { class: "badge badge-ok", text: "active" })
          ])
        ]),
        h("div", { class: "inline-form" }, [
          h("input", {
            type: "password", placeholder: "New password (min 10 chars)", value: detailPassword,
            autocomplete: "new-password", class: "input input-narrow",
            oninput: function (e) { detailPassword = e.target.value; }
          }),
          h("button", { class: "btn", disabled: state.busy, onclick: function () { resetPassword(a.id); } }, "Set password")
        ]),
        h("div", { class: "legend", text: "Setting a password signs this account out of every admin website session." })
      ]),
      h("section", { class: "section" }, [
        h("div", { class: "section-head" }, [
          h("h2", { class: "section-title", text: "Token usage" }),
          h("div", { class: "pill-row" }, daysButtons)
        ]),
        h("div", { class: "stack" }, [
          h("div", { class: "panel panel-pad" }, [
            h("div", { class: "section-head" }, [
              h("h3", { class: "section-title", text: "Last " + days + " days" }),
              h("span", { class: "hint", text: "All time: " + fmtInt(allTime.turns) + " turns · " + fmtInt(allTime.totalTokens) + " tokens · " + fmtCost(allTime.costUsd) })
            ]),
            usageCards(rangeTotals),
            rangeTotals.estimatedTurns
              ? h("div", { class: "note note-top" }, [
                  h("strong", { text: "Some usage is estimated. " }),
                  fmtInt(rangeTotals.estimatedTurns) + " of " + fmtInt(rangeTotals.turns) + " turns in this range did not include token usage from the Claude CLI, so input/output tokens were approximated from text length (~4 characters per token) and cost was left unreported. Token counts reported by Claude are used whenever available."
                ])
              : h("div", { class: "note note-top", text: "Token counts and cost in this range were reported by the Claude CLI (result or assistant stream-json usage fields)." })
          ]),
          h("div", { class: "split" }, [
            h("div", { class: "panel" }, [
              h("div", { class: "panel-pad" }, h("h3", { class: "section-title", text: "By model" })),
              usageTable(range.byModel || [], "model", "Model")
            ]),
            h("div", { class: "panel" }, [
              h("div", { class: "panel-pad" }, h("h3", { class: "section-title", text: "By day" })),
              usageTable((range.daily || []).map(function (row) { return Object.assign({}, row, { day: fmtDay(row.date) }); }), "day", "Day")
            ])
          ])
        ])
      ]),
      h("section", { class: "section" }, [
        h("div", { class: "section-head" }, [h("h2", { class: "section-title", text: "Devices" })]),
        h("div", { class: "panel" }, h("div", { class: "table-wrap" }, h("table", null, [
          h("thead", null, h("tr", null, [
            h("th", { text: "Device" }),
            h("th", { text: "Platform" }),
            h("th", { text: "Connection" }),
            h("th", { text: "Last seen" }),
            h("th", { text: "Created" }),
            h("th", { text: "Action" })
          ])),
          h("tbody", null, deviceRows)
        ])))
      ]),
      h("section", { class: "section" }, [
        h("div", { class: "section-head" }, [h("h2", { class: "section-title", text: "Recent turns" })]),
        h("div", { class: "panel" }, h("div", { class: "table-wrap" }, h("table", null, [
          h("thead", null, h("tr", null, [
            h("th", { text: "Time" }),
            h("th", { text: "Model" }),
            h("th", { class: "num", text: "Input" }),
            h("th", { class: "num", text: "Output" }),
            h("th", { class: "num", text: "Cache read" }),
            h("th", { class: "num", text: "Total" }),
            h("th", { class: "num", text: "Cost" }),
            h("th", { text: "Source" })
          ])),
          h("tbody", null, recentRows)
        ])))
      ]),
      h("section", { class: "section" }, [
        h("div", { class: "section-head" }, [h("h2", { class: "section-title", text: "Sessions" })]),
        h("div", { class: "panel" }, h("div", { class: "table-wrap" }, h("table", null, [
          h("thead", null, h("tr", null, [
            h("th", { text: "Session" }),
            h("th", { text: "State" }),
            h("th", { text: "Created" }),
            h("th", { text: "Updated" })
          ])),
          h("tbody", null, sessionRows)
        ])))
      ])
    ]);
  }

  // ---- root render --------------------------------------------------------
  function render() {
    if (!app) return;
    var nodes = [];
    if (state.view === "loading") {
      nodes.push(h("div", { class: "loading", text: "Loading admin console…" }));
    } else if (state.view === "setup") {
      nodes.push(renderSetup());
    } else if (state.view === "login" || !state.me) {
      nodes.push(renderLogin());
    } else {
      var detail = state.view === "detail" && state.detail;
      nodes.push(h("div", { class: "topbar" }, [
        h("div", { class: "topbar-left" }, [
          h("div", { class: "brand-mark", text: "C" }),
          h("div", null, [
            h("div", { class: "brand-name", text: "Central Claude Admin" }),
            h("div", { class: "who" }, [
              "Signed in as ",
              h("strong", { text: state.me.displayName + " (@" + state.me.username + ")" })
            ])
          ])
        ]),
        h("div", { class: "topbar-right" }, [
          h("button", { class: "btn", disabled: state.busy, onclick: function () { if (detail) { loadDetail(state.detail.account.id, state.detailDays); } else { clearMessages(); refreshOverview(); } } }, state.busy ? "Working…" : "Refresh"),
          h("button", { class: "btn", onclick: doLogout }, "Sign out")
        ])
      ]));
      nodes.push(detail ? renderDetail() : renderDashboard());
    }
    app.replaceChildren.apply(app, nodes);
  }

  // ---- boot ---------------------------------------------------------------
  function boot() {
    api("GET", "/admin/api/status").then(function (status) {
      state.status = status;
      if (status.setupRequired) {
        state.view = "setup";
        render();
        return null;
      }
      return api("GET", "/admin/api/me").then(function (data) {
        state.me = data.account;
        return refreshOverview();
      }).catch(function (err) {
        if (err.status === 401) {
          state.view = "login";
          render();
        } else {
          state.view = "login";
          state.error = err.message;
          render();
        }
      });
    }).catch(function (err) {
      state.view = "login";
      state.error = "Could not reach the admin API: " + err.message;
      render();
    });
  }

  boot();
})();
`;

export function getAdminAsset(pathname: string): { contentType: string; body: string } | null {
  if (pathname === "/admin" || pathname === "/admin/" || pathname === "/admin/index.html") {
    return { contentType: "text/html; charset=utf-8", body: ADMIN_HTML };
  }
  if (pathname === "/admin/assets/app.css") {
    return { contentType: "text/css; charset=utf-8", body: ADMIN_CSS };
  }
  if (pathname === "/admin/assets/app.js") {
    return { contentType: "text/javascript; charset=utf-8", body: ADMIN_JS };
  }
  return null;
}
