/* Student chat page. One WebSocket to /ws. The server never sends user ids or aliases to this page.
   The browser keeps a random device id (localStorage) that is sent once, when the anonymous account is made. */
(function () {
  "use strict";
  var $ = function (s) { return document.querySelector(s); };
  var cfg = null, me = null, ws = null, state = "home", picks = [], retry = 0, stopped = false, pingT = 0;
  var lastChatEnded = 0, typingSent = 0, typingT = 0, confirmT = 0, pending = {};

  function show(id) { document.querySelectorAll(".screen").forEach(function (s) { s.hidden = s.id !== id; }); }
  function api(path, body) {
    return fetch(path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {}).then(function (r) { return r.json(); });
  }
  function toast(t) { var el = $("#toast"); el.textContent = t; el.hidden = false; clearTimeout(toast.t); toast.t = setTimeout(function () { el.hidden = true; }, 3500); }
  function esc(s) { var d = document.createElement("div"); d.textContent = s; return d.innerHTML; }

  // ---------- start ----------
  Promise.all([api("/api/config"), api("/api/me")]).then(function (r) {
    cfg = r[0]; me = r[1];
    document.title = cfg.appName;
    document.querySelectorAll("[data-app-name]").forEach(function (e) { e.textContent = cfg.appName; });
    $("#ret-days").textContent = cfg.retentionDays;
    try { picks = JSON.parse(localStorage.getItem("cc_interests") || "[]"); } catch (e) { picks = []; }
    drawInterests(); drawReasons();
    route();
  });

  function route() {
    if (!me.signedIn) return show("s-welcome");
    $("#admin-link").hidden = !me.staff;
    if (me.restricted) return stop(me.restricted);
    show("s-home");
    connect();
  }

  // ---------- device id + simple browser fingerprint (used only to enforce bans) ----------
  function deviceId() {
    var d = "";
    try { d = localStorage.getItem("cc_device") || ""; } catch (e) { /* ignore */ }
    if (!/^[a-f0-9]{32}$/.test(d)) {
      var b = new Uint8Array(16); crypto.getRandomValues(b);
      d = Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");
      try { localStorage.setItem("cc_device", d); } catch (e) { /* ignore */ }
    }
    return d;
  }
  function fingerprint() {
    var parts = [navigator.userAgent, navigator.language, (navigator.languages || []).join(","), Intl.DateTimeFormat().resolvedOptions().timeZone,
      screen.width + "x" + screen.height + "x" + screen.colorDepth, window.devicePixelRatio, navigator.hardwareConcurrency, navigator.maxTouchPoints, navigator.platform].join("|");
    if (!window.crypto || !crypto.subtle) return Promise.resolve("");
    return crypto.subtle.digest("SHA-256", new TextEncoder().encode(parts)).then(function (h) {
      return Array.prototype.map.call(new Uint8Array(h), function (x) { return ("0" + x.toString(16)).slice(-2); }).join("").slice(0, 40);
    });
  }

  // ---------- start (creates the anonymous account) ----------
  $("#f-start").addEventListener("submit", function (e) {
    e.preventDefault();
    $("#start-err").hidden = true;
    fingerprint().then(function (fp) {
      return api("/api/start", { accept_terms: $("#p-terms").checked, device: deviceId(), fp: fp });
    }).then(function (r) {
      if (!r.ok) {
        if (r.error === "banned") return stop({ e: "banned", msg: r.msg });
        $("#start-err").textContent = r.msg || "Something went wrong. Try again."; $("#start-err").hidden = false; return;
      }
      api("/api/me").then(function (m) { me = m; route(); });
    });
  });

  $("#show-rules").addEventListener("click", function (e) { e.preventDefault(); $("#d-rules").showModal(); });

  // ---------- interests ----------
  function drawInterests() {
    $("#interests").innerHTML = cfg.interests.map(function (i) {
      return "<button type='button' class='chip" + (picks.indexOf(i.id) >= 0 ? " on" : "") + "' data-id='" + i.id + "'>" + esc(i.name) + "</button>";
    }).join("");
  }
  $("#interests").addEventListener("click", function (e) {
    var b = e.target.closest(".chip"); if (!b) return;
    var id = Number(b.dataset.id), at = picks.indexOf(id);
    if (at >= 0) picks.splice(at, 1); else if (picks.length < 6) picks.push(id); else return toast("You can pick up to 6.");
    localStorage.setItem("cc_interests", JSON.stringify(picks));
    drawInterests();
  });
  function interestName(id) { var i = cfg.interests.filter(function (x) { return x.id === id; })[0]; return i ? i.name : ""; }

  // ---------- socket ----------
  function connect() {
    if (stopped || (ws && ws.readyState <= 1)) return;
    ws = new WebSocket((location.protocol === "https:" ? "wss://" : "ws://") + location.host + "/ws");
    ws.onopen = function () { retry = 0; ping(); };
    ws.onmessage = function (e) {
      if (e.data === "pong") { clearTimeout(pongT); return; }
      var m; try { m = JSON.parse(e.data); } catch (err) { return; }
      onServer(m);
    };
    ws.onclose = function () {
      clearTimeout(pingT); clearTimeout(pongT);
      if (stopped) return;
      if (state === "chatting") setStatus("Reconnecting…");
      retry++;
      setTimeout(connect, Math.min(1000 * Math.pow(2, retry - 1), 8000) * (0.5 + Math.random()));
    };
  }
  function send(o) { if (ws && ws.readyState === 1) { ws.send(typeof o === "string" ? o : JSON.stringify(o)); return true; } return false; }
  // Every 25 s: no "pong" within 8 s means the connection is dead, so close it and reconnect.
  var pongT = 0;
  function ping() {
    clearTimeout(pingT);
    pingT = setTimeout(function () { if (send("ping")) { var s = ws; clearTimeout(pongT); pongT = setTimeout(function () { s.close(); }, 8000); } ping(); }, 25000);
  }
  document.addEventListener("visibilitychange", function () { if (!document.hidden && !stopped && (!ws || ws.readyState > 1)) connect(); });

  function onServer(m) {
    switch (m.t) {
      case "hello": case "count": $("#online").textContent = m.n; break;
      case "searching": setState("searching"); break;
      case "match":
        setState("chatting");
        if (m.resumed) {
          $("#messages").innerHTML = "";
          sys("Reconnected to your chat.");
          (m.history || []).forEach(function (h) { if (!h.blocked) bubble(h.x, h.mine ? "me" : "them"); });
        } else {
          $("#messages").innerHTML = "";
          sys("You're now chatting with a random student. Say hi!");
          if (m.shared && m.shared.length) sys("You both like: " + m.shared.map(interestName).join(", "));
          if (m.icebreaker) sys("Icebreaker: " + m.icebreaker);
        }
        break;
      case "msg": $("#typing").hidden = true; bubble(m.x, "them"); break;
      case "ack": {
        var p = pending[m.id]; if (p) { p.classList.remove("pending"); delete pending[m.id]; }
        if (m.warn) sys(m.warn, "warn");
        if (m.support) sys(m.support, "support");
        break;
      }
      case "err": {
        var q = m.id && pending[m.id]; if (q) { q.classList.add("failed"); q.classList.remove("pending"); delete pending[m.id]; }
        if (m.msg) sys(m.msg, m.e === "blocked" ? "bad" : "warn");
        break;
      }
      case "typ":
        $("#typing").hidden = !m.on;
        clearTimeout(typingT);
        if (m.on) typingT = setTimeout(function () { $("#typing").hidden = true; }, 5000);
        break;
      case "away": setStatus("Stranger's connection dropped, waiting…"); break;
      case "back": setStatus("Connected"); break;
      case "end": {
        var why = { left: "Stranger has left the chat.", disconnected: "Stranger disconnected.", ended_by_admin: "This chat was ended by an admin.", reported: "The chat has ended.", blocked: "The chat has ended." }[m.why] || "The chat has ended.";
        ended(why);
        break;
      }
      case "reported": toast("Report sent. Thank you, an admin will review it."); ended("You reported this chat."); break;
      case "blocked": toast("Blocked. You won't be matched again."); ended("You blocked this person."); break;
      case "stopped": stop(m); break;
    }
  }

  function stop(m) {
    if (m.e === "replaced") {
      stopped = true;
      $("#stop-title").textContent = "Open in another tab";
      $("#stop-msg").textContent = m.msg;
      $("#btn-retry").hidden = false;
      return show("s-stopped");
    }
    stopped = true;
    if (ws) try { ws.close(); } catch (e) { /* ignore */ }
    if (m.e === "signin") { location.reload(); return; }
    $("#stop-title").textContent = m.e === "suspended" ? "Account suspended" : "Account banned";
    $("#stop-msg").textContent = m.msg;
    $("#btn-retry").hidden = true;
    show("s-stopped");
  }
  $("#btn-retry").addEventListener("click", function () { stopped = false; show("s-home"); state = "home"; connect(); });

  // ---------- chat state ----------
  function setStatus(t) { $("#status").textContent = t; }
  function setState(s) {
    state = s;
    var input = $("#input"), next = $("#btn-next");
    next.classList.remove("confirm"); clearTimeout(confirmT);
    if (s === "searching") {
      show("s-chat"); $("#messages").innerHTML = ""; sys("Looking for a student to chat with…");
      setStatus("Searching…"); input.disabled = true; $("#btn-send").disabled = true; next.textContent = "Cancel";
      $("#btn-report").hidden = true; $("#btn-block").hidden = true; $("#typing").hidden = true;
    } else if (s === "chatting") {
      show("s-chat"); setStatus("Connected"); input.disabled = false; $("#btn-send").disabled = false; next.textContent = "Esc";
      $("#btn-report").hidden = false; $("#btn-block").hidden = false; input.focus();
    } else if (s === "ended") {
      setStatus("Chat ended"); input.disabled = true; $("#btn-send").disabled = true; next.textContent = "New";
      $("#typing").hidden = true;
    }
  }
  function ended(text) {
    lastChatEnded = Date.now();
    setState("ended");
    var d = sys(text);
    var again = document.createElement("div"); again.className = "again";
    again.innerHTML = "<button class='ghost' data-act='new'>New chat</button><button class='ghost' data-act='home'>Home</button>";
    d.appendChild(again);
    // Report and Block stay available for 2 minutes after the chat ends.
    setTimeout(function () { if (state === "ended") { $("#btn-report").hidden = true; $("#btn-block").hidden = true; } }, 115000);
  }
  function start() {
    if (!send({ t: "find", it: picks })) { toast("Connecting… try again in a second."); connect(); return; }
    setState("searching");
  }
  $("#btn-start").addEventListener("click", start);
  $("#messages").addEventListener("click", function (e) {
    var b = e.target.closest("[data-act]"); if (!b) return;
    if (b.dataset.act === "new") start();
    if (b.dataset.act === "home") { state = "home"; show("s-home"); }
  });
  $("#btn-next").addEventListener("click", function () {
    var next = $("#btn-next");
    if (state === "searching") { send({ t: "cancel" }); state = "home"; return show("s-home"); }
    if (state === "ended") return start();
    if (state === "chatting") {
      if (!next.classList.contains("confirm")) {
        next.classList.add("confirm"); next.textContent = "Sure?";
        confirmT = setTimeout(function () { next.classList.remove("confirm"); next.textContent = "Esc"; }, 3000);
        return;
      }
      send({ t: "end" }); ended("You left the chat.");
    }
  });
  document.addEventListener("keydown", function (e) { if (e.key === "Escape" && !$("#s-chat").hidden && !document.querySelector("dialog[open]")) $("#btn-next").click(); });

  // ---------- messages ----------
  function bubble(text, who) {
    var d = document.createElement("div"); d.className = "msg " + who; d.textContent = text;
    $("#messages").appendChild(d); scroll(); return d;
  }
  function sys(text, kind) {
    var d = document.createElement("div"); d.className = "sys" + (kind ? " " + kind : ""); d.textContent = text;
    $("#messages").appendChild(d); scroll(); return d;
  }
  function scroll() { var m = $("#messages"); m.scrollTop = m.scrollHeight; }

  $("#f-send").addEventListener("submit", function (e) {
    e.preventDefault();
    var input = $("#input"), text = input.value.trim();
    if (!text || state !== "chatting") return;
    var id = String(Date.now()) + Math.floor(Math.random() * 1e6);
    var b = bubble(text, "me"); b.classList.add("pending"); pending[id] = b;
    if (!send({ t: "msg", id: id, x: text })) { b.classList.add("failed"); sys("Not connected. Message not sent.", "warn"); }
    input.value = ""; input.style.height = ""; typingSent = 0; send({ t: "typ", on: false });
  });
  $("#input").addEventListener("keydown", function (e) {
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); $("#f-send").requestSubmit(); }
  });
  $("#input").addEventListener("input", function () {
    var t = $("#input"); t.style.height = ""; t.style.height = Math.min(t.scrollHeight, 120) + "px";
    if (Date.now() - typingSent > 3000) { typingSent = Date.now(); send({ t: "typ", on: true }); }
  });

  // ---------- report / block ----------
  function drawReasons() {
    var names = { sexual_harassment: "Sexual harassment", threats: "Threats or violence", hate: "Hate speech", bullying: "Bullying or insults", spam: "Spam or scam", underage: "Seems under 18", other: "Something else" };
    $("#reasons").innerHTML = cfg.reasons.map(function (r, i) {
      return "<label class='reason'><input type='radio' name='reason' value='" + r + "'" + (i === 0 ? " checked" : "") + "> " + (names[r] || r) + "</label>";
    }).join("");
  }
  $("#btn-report").addEventListener("click", function () { $("#r-note").value = ""; $("#d-report").showModal(); });
  $("#d-report").addEventListener("close", function () {
    if ($("#d-report").returnValue !== "ok") return;
    var r = document.querySelector("input[name=reason]:checked");
    send({ t: "report", r: r ? r.value : "other", note: $("#r-note").value });
  });
  $("#btn-block").addEventListener("click", function () {
    if (confirm("Block this person? The chat ends and you won't be matched with them again.")) send({ t: "block" });
  });

  window.addEventListener("beforeunload", function () { stopped = true; });
})();
