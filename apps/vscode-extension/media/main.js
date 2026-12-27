(function () {
  "use strict";

  const vscode = acquireVsCodeApi();
  const app = document.getElementById("app");

  /** @type {any} */
  let state = null;
  let activeTab = "chat";
  // Account sign-in form draft (kept across re-renders; password cleared after success).
  const loginDraft = { vpsUrl: "", username: "", password: "", deviceName: "" };
  let loginPending = false;

  // ---- tiny DOM helpers (no innerHTML anywhere) ---------------------------
  function el(tag, attrs, children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (value === undefined || value === null || value === false) continue;
        if (key === "class") node.className = value;
        else if (key === "text") node.textContent = value;
        else if (key === "dataset") {
          for (const dk of Object.keys(value)) node.dataset[dk] = value[dk];
        } else if (key.startsWith("on") && typeof value === "function") {
          node.addEventListener(key.slice(2), value);
        } else if (value === true) node.setAttribute(key, "");
        else node.setAttribute(key, String(value));
      }
    }
    if (children) {
      for (const child of Array.isArray(children) ? children : [children]) {
        if (child === undefined || child === null || child === false) continue;
        node.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
      }
    }
    return node;
  }

  function clone(obj) {
    return obj === undefined ? undefined : JSON.parse(JSON.stringify(obj));
  }

  function shortId(id) {
    return typeof id === "string" ? id.slice(0, 8) : "";
  }

  function timeLabel(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function formatSeconds(untilIso) {
    const ms = new Date(untilIso).getTime() - Date.now();
    if (!Number.isFinite(ms)) return "";
    const s = Math.max(0, Math.ceil(ms / 1000));
    const m = Math.floor(s / 60);
    return m > 0 ? `${m}m ${s % 60}s` : `${s}s`;
  }

  // ---- actions -------------------------------------------------------------
  function post(message) {
    vscode.postMessage(message);
  }

  function sendPrompt() {
    const input = document.getElementById("prompt-input");
    if (!input) return;
    const text = input.value;
    if (!text || !text.trim()) return;
    input.value = "";
    post({ type: "sendPrompt", text });
  }

  function setTab(tab) {
    activeTab = tab;
    render();
  }

  // ---- sections ------------------------------------------------------------
  function renderHeader() {
    if (!state || !state.snapshot) {
      return el("header", { class: "cc-header" }, [
        el("div", { class: "cc-title" }, "Central Claude"),
        el("div", { class: "cc-subtitle" }, "Local agent not reachable. Start it with `central-agent run`, then Refresh."),
        el("div", { class: "cc-actions-inline" }, [
          el("button", { class: "cc-btn", onclick: () => post({ type: "refresh" }) }, "Refresh"),
        ]),
      ]);
    }
    const snap = state.snapshot;
    const conn = snap.connection || {};
    let badgeText = "Unpaired";
    let badgeClass = "cc-badge cc-badge-warn";
    if (snap.paired && snap.connected) {
      badgeText = "Connected";
      badgeClass = "cc-badge cc-badge-ok";
    } else if (snap.paired) {
      badgeText = conn.state === "reconnecting" ? `Reconnecting (${conn.attempt || 0})` : `Paired · ${conn.state || "disconnected"}`;
      badgeClass = "cc-badge cc-badge-muted";
    }
    const actions = [];
    if (snap.paired) {
      if (snap.connected) {
        actions.push(el("button", { class: "cc-btn", onclick: () => post({ type: "disconnect" }) }, "Disconnect"));
      } else {
        actions.push(el("button", { class: "cc-btn cc-btn-primary", onclick: () => post({ type: "connect" }) }, "Connect"));
      }
      if (snap.account) {
        actions.push(el("button", { class: "cc-btn", title: "Forget this device's credential on this computer", onclick: () => post({ type: "logout" }) }, "Sign out"));
      } else {
        actions.push(el("button", { class: "cc-btn", onclick: () => post({ type: "pairDevice" }) }, "Re-pair"));
      }
    }
    actions.push(el("button", { class: "cc-btn", title: "Refresh", onclick: () => post({ type: "refresh" }) }, "Refresh"));

    const account = snap.account;
    const subtitleParts = [];
    if (!snap.paired) {
      subtitleParts.push("Not signed in yet.");
    } else {
      if (account) subtitleParts.push(`Signed in as ${account.displayName} (@${account.username})`);
      subtitleParts.push(`VPS: ${snap.vpsUrl || ""}`);
      if (snap.deviceId) subtitleParts.push(`Device ${shortId(snap.deviceId)}`);
    }

    return el("header", { class: "cc-header" }, [
      el("div", { class: "cc-header-row" }, [
        el("div", { class: "cc-title" }, snap.deviceName || "This computer"),
        el("span", { class: badgeClass, text: badgeText }),
      ]),
      el("div", { class: "cc-subtitle" }, subtitleParts.join(" · ")),
      conn.lastError && snap.paired && !snap.connected
        ? el("div", { class: "cc-subtitle cc-warn" }, `Last error: ${conn.lastError}`)
        : null,
      el("div", { class: "cc-actions-inline" }, actions),
    ]);
  }

  function renderBanners() {
    const parts = [];
    if (state && state.error) {
      parts.push(
        el("div", { class: "cc-banner cc-banner-error" }, [
          el("span", { text: state.error }),
          el("button", { class: "cc-banner-close", title: "Dismiss", onclick: () => post({ type: "dismissMessage" }) }, "×"),
        ]),
      );
    } else if (state && state.notice) {
      parts.push(
        el("div", { class: "cc-banner cc-banner-info" }, [
          el("span", { text: state.notice }),
          el("button", { class: "cc-banner-close", title: "Dismiss", onclick: () => post({ type: "dismissMessage" }) }, "×"),
        ]),
      );
    }
    return parts;
  }

  function loginField(labelText, inputNode, hint) {
    return el("div", { class: "cc-field" }, [
      el("label", { class: "cc-field-label", text: labelText }),
      inputNode,
      hint ? el("div", { class: "cc-muted cc-small", text: hint }) : null,
    ]);
  }

  function loginInput(id, type, value, placeholder, onInput, autocomplete) {
    return el("input", {
      id,
      class: "cc-text-input",
      type,
      value: value || "",
      placeholder: placeholder || "",
      autocomplete: autocomplete || "off",
      spellcheck: "false",
      oninput: (e) => onInput(e.target.value),
      onkeydown: (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          submitLogin();
        }
      },
    });
  }

  function submitLogin() {
    if (loginPending) return;
    loginPending = true;
    post({
      type: "login",
      vpsUrl: loginDraft.vpsUrl.trim(),
      username: loginDraft.username.trim(),
      password: loginDraft.password,
      displayName: loginDraft.deviceName.trim(),
    });
    render();
  }

  function renderLogin() {
    const snap = state && state.snapshot;
    const suggestedUrl = loginDraft.vpsUrl || (snap && snap.vpsUrl) || "";
    return el("section", { class: "cc-login" }, [
      el("div", { class: "cc-card cc-login-card" }, [
        el("h2", { class: "cc-login-title", text: "Sign in" }),
        el("p", { class: "cc-muted cc-small", text: "Use the username and password created for you by your server admin. Claude runs on the server and reaches your local folder only through this computer's local agent; file contents Claude reads are sent to the server and onward to Anthropic's API for inference." }),
        el("form", {
          class: "cc-login-form",
          onsubmit: (e) => {
            e.preventDefault();
            submitLogin();
          },
        }, [
          loginField(
            "Server URL",
            loginInput("login-url", "url", suggestedUrl, "https://claude.example.com", (v) => { loginDraft.vpsUrl = v; }, "url"),
          ),
          loginField(
            "Username",
            loginInput("login-username", "text", loginDraft.username, "your username", (v) => { loginDraft.username = v; }, "username"),
          ),
          loginField(
            "Password",
            loginInput("login-password", "password", loginDraft.password, "your password", (v) => { loginDraft.password = v; }, "current-password"),
          ),
          loginField(
            "Device name (optional)",
            loginInput("login-device", "text", loginDraft.deviceName, (snap && snap.deviceName) || "This computer", (v) => { loginDraft.deviceName = v; }, "off"),
            "Shown in the admin site so you can recognise and revoke this computer.",
          ),
          el("button", { class: "cc-btn cc-btn-primary cc-btn-block", type: "submit", disabled: loginPending }, loginPending ? "Signing in…" : "Sign in"),
        ]),
        el("div", { class: "cc-divider" }, [el("span", { text: "or" })]),
        el("button", { class: "cc-btn cc-btn-block", disabled: loginPending, onclick: () => post({ type: "pairDevice" }) }, "Pair with a one-time code"),
        el("p", { class: "cc-muted cc-small cc-login-hint", text: "Use https:// normally. http:// is accepted for localhost, or for a direct server IP when the local agent runs with CCP_ALLOW_INSECURE_HTTP=true (traffic is then unencrypted)." }),
      ]),
    ]);
  }

  function renderApprovals() {
    if (!state || !state.snapshot) return null;
    const pending = state.snapshot.approvals.filter((a) => a.state === "pending");
    if (pending.length === 0) return null;
    const cards = pending.map((a) => {
      const decide = (decision) => post({ type: "decideApproval", approvalId: a.approvalId, decision });
      const children = [
        el("div", { class: "cc-approval-head" }, [
          el("span", { class: "cc-approval-kind", text: a.kind === "patch" ? "Patch approval" : "Task approval" }),
          el("span", { class: "cc-approval-meta", text: `${a.workspaceName} · expires in ${formatSeconds(a.expiresAt)}` }),
        ]),
        el("div", { class: "cc-approval-summary", text: a.summary }),
      ];
      if (a.kind === "task" && a.task) {
        children.push(
          el("div", { class: "cc-approval-detail" }, [
            el("div", { class: "cc-kv" }, [el("span", { class: "cc-k", text: "Command" }), el("code", { text: [a.task.command, ...a.task.args].join(" ") })]),
            el("div", { class: "cc-kv" }, [el("span", { class: "cc-k", text: "Working dir" }), el("span", { text: a.task.cwdLabel })]),
            el("div", { class: "cc-kv" }, [el("span", { class: "cc-k", text: "May modify files" }), el("span", { text: a.task.mayModifyFiles ? "Yes" : "No" })]),
            el("div", { class: "cc-kv" }, [el("span", { class: "cc-k", text: "Expected effects" }), el("span", { text: a.task.expectedSideEffects })]),
          ]),
        );
      }
      if (a.kind === "patch" && a.patch) {
        children.push(
          el("div", { class: "cc-approval-detail" }, [
            el("div", { class: "cc-kv" }, [el("span", { class: "cc-k", text: "File" }), el("code", { text: a.patch.path })]),
            el("pre", { class: "cc-diff", text: a.patch.diff }),
          ]),
        );
      }
      children.push(
        el("div", { class: "cc-approval-actions" }, [
          el("button", { class: "cc-btn cc-btn-primary", onclick: () => decide("approve") }, "Approve"),
          el("button", { class: "cc-btn cc-btn-danger", onclick: () => decide("deny") }, "Deny"),
        ]),
      );
      return el("section", { class: "cc-card cc-approval" }, children);
    });
    return el("section", { class: "cc-section" }, [
      el("h2", { class: "cc-h2" }, `Pending approvals (${pending.length})`),
      ...cards,
    ]);
  }

  function renderWorkspaceBar() {
    if (!state || !state.snapshot) return null;
    const workspaces = state.snapshot.workspaces.filter((w) => w.enabled);
    const options = workspaces.map((w) =>
      el("option", { value: w.workspaceId, selected: w.workspaceId === state.selectedWorkspaceId }, w.displayName),
    );
    const select = el("select", { class: "cc-select", onchange: (e) => post({ type: "selectWorkspace", workspaceId: e.target.value }) }, options);
    return el("section", { class: "cc-toolbar" }, [
      el("label", { class: "cc-label", for: "workspace-select" }, "Workspace"),
      select,
      el("button", { class: "cc-btn", onclick: () => post({ type: "registerWorkspace" }), title: "Choose a local folder to make available to Claude" }, "Register Folder"),
      el("button", {
        class: "cc-btn",
        disabled: !state.selectedWorkspaceId,
        title: "Unregister the selected workspace from this computer",
        onclick: () => state.selectedWorkspaceId && post({ type: "unregisterWorkspace", workspaceId: state.selectedWorkspaceId }),
      }, "Unregister"),
    ]);
  }

  function renderSessions() {
    if (!state || !state.snapshot || !state.snapshot.connected) return null;
    const sessions = state.sessions || [];
    const items = sessions.map((s) =>
      el("li", {
        class: `cc-session ${s.id === state.activeSessionId ? "cc-session-active" : ""}`,
        onclick: () => post({ type: "selectSession", sessionId: s.id }),
        title: s.lastError || s.id,
      }, [
        el("span", { class: `cc-dot cc-dot-${s.state}` }),
        el("span", { class: "cc-session-title", text: s.title || shortId(s.id) }),
        el("span", { class: "cc-session-meta", text: `${s.state} · ${timeLabel(s.updatedAt)}` }),
      ]),
    );
    return el("details", { class: "cc-sessions", open: sessions.length <= 1 }, [
      el("summary", { class: "cc-summary" }, [
        `Sessions (${sessions.length}) `,
        el("button", {
          class: "cc-btn cc-btn-small",
          onclick: (e) => {
            e.preventDefault();
            e.stopPropagation();
            post({ type: "newSession" });
          },
        }, "New Session"),
      ]),
      sessions.length === 0
        ? el("div", { class: "cc-muted cc-pad" }, "No sessions yet. Register a folder, then create a new session.")
        : el("ul", { class: "cc-session-list" }, items),
    ]);
  }

  function renderTranscript() {
    const transcript = (state && state.transcript) || [];
    const nodes = transcript.map((entry) => {
      const role = entry.role || "assistant";
      const children = [];
      if (role === "assistant" && entry.toolCalls && entry.toolCalls.length) {
        children.push(el("div", { class: "cc-toolcalls" }, entry.toolCalls.map((name) => el("span", { class: "cc-chip", text: name }))));
      }
      if (entry.text) children.push(el("div", { class: "cc-msg-text", text: entry.text }));
      return el("div", { class: `cc-msg cc-msg-${role}` }, children);
    });
    if (nodes.length === 0) {
      nodes.push(
        el("div", { class: "cc-empty" }, [
          el("p", { text: "No messages in this session yet." }),
          el("p", { class: "cc-muted", text: "Claude runs on your VPS and can inspect the registered local folder only through this computer's local agent. File content read by Claude is sent to the VPS and onward to Anthropic's API for inference." }),
        ]),
      );
    }
    return el("div", { class: "cc-transcript", id: "transcript" }, nodes);
  }

  function renderComposer() {
    const connected = !!(state && state.snapshot && state.snapshot.connected);
    const ready = connected && state.activeSessionId;
    const busy = !!(state && state.busy);
    const input = el("textarea", {
      id: "prompt-input",
      class: "cc-input",
      rows: "3",
      placeholder: ready ? "Ask Claude to inspect, explain, or propose changes in this workspace…" : "Create or select a session first",
      disabled: !ready || busy,
      onkeydown: (e) => {
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          sendPrompt();
        }
      },
    });
    return el("div", { class: "cc-composer" }, [
      input,
      el("div", { class: "cc-composer-actions" }, [
        el("span", { class: "cc-muted cc-small" }, busy ? "Sending…" : "Enter to send · Shift+Enter for a new line"),
        el("button", { class: "cc-btn cc-btn-primary", disabled: !ready || busy, onclick: sendPrompt }, "Send"),
      ]),
    ]);
  }

  function renderChat() {
    return el("div", { class: "cc-chat" }, [renderTranscript(), renderComposer()]);
  }

  function renderWorkspacesTab() {
    if (!state || !state.snapshot) return el("div", { class: "cc-pad cc-muted" }, "Local agent not reachable.");
    const workspaces = state.snapshot.workspaces || [];
    if (workspaces.length === 0) {
      return el("div", { class: "cc-pad" }, [
        el("p", { class: "cc-muted", text: "No folders are registered on this computer. Registering a folder lets Claude read and search it (and propose patches or run allowlisted tasks with your approval)." }),
        el("button", { class: "cc-btn cc-btn-primary", onclick: () => post({ type: "registerWorkspace" }) }, "Register Folder"),
      ]);
    }
    return el("div", { class: "cc-pad" }, workspaces.map((w) =>
      el("section", { class: "cc-card" }, [
        el("div", { class: "cc-card-title" }, [w.displayName, w.enabled ? null : el("span", { class: "cc-badge cc-badge-muted", text: "disabled" })]),
        el("div", { class: "cc-mono cc-small", text: w.canonicalLocalPath }),
        el("div", { class: "cc-muted cc-small", text: `Last used: ${w.lastSeenAt ? new Date(w.lastSeenAt).toLocaleString() : "never"}` }),
        el("div", { class: "cc-card-actions" }, [
          el("button", { class: "cc-btn cc-btn-small cc-btn-primary", disabled: !state.snapshot.connected, onclick: () => post({ type: "newSession", workspaceId: w.workspaceId }) }, "New Session"),
          el("button", { class: "cc-btn cc-btn-small cc-btn-danger", onclick: () => post({ type: "unregisterWorkspace", workspaceId: w.workspaceId }) }, "Unregister"),
        ]),
        el("details", { class: "cc-tasks" }, [
          el("summary", { class: "cc-summary", text: `Allowlisted tasks (${(w.tasks || []).length})` }),
          el("ul", { class: "cc-task-list" }, (w.tasks || []).map((t) =>
            el("li", {}, [
              el("div", { class: "cc-mono cc-small", text: [t.command, ...t.args].join(" ") }),
              el("div", { class: "cc-muted cc-small", text: `${t.label} · ${t.expectedSideEffects}${t.mayModifyFiles ? " · may modify files" : ""}` }),
            ]),
          )),
        ]),
      ]),
    ));
  }

  function render() {
    if (!app) return;
    const keepScroll = activeTab === "chat";
    const parts = [];
    if (!state) {
      parts.push(el("div", { class: "cc-loading", text: "Loading…" }));
    } else {
      parts.push(renderHeader());
      parts.push(...renderBanners());
      if (state.snapshot && !state.snapshot.paired) {
        parts.push(renderLogin());
      } else {
        parts.push(renderApprovals());
        if (activeTab === "chat") {
          parts.push(renderWorkspaceBar());
          parts.push(renderSessions());
          parts.push(renderChat());
        } else {
          parts.push(el("div", { class: "cc-tabs" }, [
            el("button", { class: `cc-tab ${activeTab === "chat" ? "cc-tab-active" : ""}`, onclick: () => setTab("chat") }, "Chat"),
            el("button", { class: `cc-tab ${activeTab === "workspaces" ? "cc-tab-active" : ""}`, onclick: () => setTab("workspaces") }, "Workspaces"),
          ]));
          parts.push(renderWorkspacesTab());
        }
        if (activeTab === "chat") {
          parts.push(el("div", { class: "cc-tabs cc-tabs-bottom" }, [
            el("button", { class: `cc-tab ${activeTab === "chat" ? "cc-tab-active" : ""}`, onclick: () => setTab("chat") }, "Chat"),
            el("button", { class: `cc-tab ${activeTab === "workspaces" ? "cc-tab-active" : ""}`, onclick: () => setTab("workspaces") }, "Workspaces"),
          ]));
        }
      }
    }
    const previous = document.getElementById("transcript");
    const wasAtBottom = previous ? previous.scrollHeight - previous.scrollTop - previous.clientHeight < 60 : true;
    const previousTop = previous ? previous.scrollTop : 0;

    app.replaceChildren(...parts);

    const transcript = document.getElementById("transcript");
    if (transcript) {
      transcript.scrollTop = keepScroll && !wasAtBottom ? previousTop : transcript.scrollHeight;
    }
  }

  window.addEventListener("message", (event) => {
    const msg = event.data;
    if (!msg || msg.type !== "state") return;
    state = msg.state;
    loginPending = false;
    if (state && state.snapshot && state.snapshot.paired) loginDraft.password = "";
    render();
  });

  // Ask the extension for the initial state.
  post({ type: "ready" });

  // Re-render once a second so approval countdowns stay fresh.
  setInterval(() => {
    if (state && state.snapshot && state.snapshot.approvals.some((a) => a.state === "pending")) render();
  }, 1000);
})();
