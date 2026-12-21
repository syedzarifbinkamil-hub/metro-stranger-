/* Admin panel. Talks to /api/admin/*. Students are anonymous (fake name + hidden id).
   Admins also see IP addresses, devices and linked accounts, and can ban IPs. */
(function () {
  "use strict";
  var $ = function (s) { return document.querySelector(s); };
  var list = $("#list"), detail = $("#detail");
  var role = "", tab = "live", selected = null, listTimer = 0, chatTimer = 0;
  var openChatState = null; // {id, last, live}

  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function time(ms) { return ms ? new Date(ms).toLocaleString() : ""; }
  function hm(ms) { var d = new Date(ms); return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
  function ago(ms) { var s = Math.round((Date.now() - ms) / 1000); return s < 60 ? s + "s" : s < 3600 ? Math.round(s / 60) + "m" : s < 86400 ? Math.round(s / 3600) + "h" : Math.round(s / 86400) + "d"; }
  function api(path, body) {
    return fetch("/api/admin" + path, body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : {})
      .then(function (r) { return r.json(); });
  }
  function who(w) {
    if (!w || !w.id) return "<span class='muted'>system</span>";
    var st = w.status && w.status !== "active" ? " <span class='status-" + w.status + "'>(" + w.status + ")</span>" : "";
    var ip = w.last_ip ? " <span class='id'>" + esc(w.last_ip) + "</span>" : "";
    var staff = w.role && w.role !== "student" ? " <span class='pill'>" + esc(w.role) + "</span>" : "";
    return "<a href='#' class='who' data-user='" + esc(w.id) + "'>" + esc(w.alias || "") + " <span class='id'>" + esc(w.id) + "</span></a>" + ip + staff + st;
  }
  function sev(s) { return s ? "<span class='pill sev" + s + "'>severity " + s + "</span>" : ""; }
  function kinds(arr) { return (arr || []).map(function (k) { return "<span class='pill" + (k === "ban_evasion" ? " sev1" : "") + "'>" + esc(k === "ban_evasion" ? "possible ban evasion" : k.replace(/_/g, " ")) + "</span>"; }).join(""); }
  function msg(text) { alert(text); }

  // ---------- tabs ----------
  document.querySelectorAll("#tabs button").forEach(function (b) {
    b.addEventListener("click", function () { setTab(b.dataset.tab); });
  });
  function setTab(t) {
    tab = t;
    document.querySelectorAll("#tabs button").forEach(function (b) { b.classList.toggle("on", b.dataset.tab === t); });
    clearInterval(listTimer);
    list.innerHTML = "<p class='muted'>Loading…</p>";
    var f = TABS[t];
    f();
    if (t === "live" || t === "flags" || t === "reports") listTimer = setInterval(f, 4000);
  }

  var TABS = {
    live: function () {
      api("/live").then(function (r) {
        if (tab !== "live") return;
        list.innerHTML = "<h2>Live chats (" + r.chats.length + ")</h2><p class='muted small'>Updates every few seconds. Chats with flags are listed first.</p>" +
          (r.chats.length ? "" : "<p class='muted'>No chats right now.</p>") +
          r.chats.map(function (c) {
            return "<div class='row" + (selected === c.chat_id ? " sel" : "") + "' data-chat='" + c.chat_id + "'><div class='t'><span class='live-dot'>" + esc(c.chat_id) + "</span><span class='muted small'>" + ago(c.started_at) + " · " + c.messages + " msgs</span></div>" +
              "<div class='small'>A: " + who(c.user_a) + "</div><div class='small'>B: " + who(c.user_b) + "</div>" +
              (c.flags ? "<div>" + sev(c.severity) + " <span class='pill'>" + c.flags + " flags</span></div>" : "") + "</div>";
          }).join("");
      });
    },
    flags: function () {
      api("/flags").then(function (r) {
        if (tab !== "flags") return;
        list.innerHTML = "<h2>Flagged (" + r.flags.length + ")</h2><p class='muted small'>Messages the filter marked (abusive words, contact sharing, money, possible under-18, self-harm) and new accounts that look like a banned person coming back. Most serious first.</p>" +
          (r.flags.length ? "" : "<p class='muted'>Nothing to review.</p>") +
          r.flags.map(function (f) {
            var acct = f.chat_id.indexOf("acct:") === 0;
            return "<div class='row" + (selected === f.chat_id ? " sel" : "") + "' " + (acct ? "data-user-row='" + esc(f.chat_id.slice(5)) + "' data-flagkey='" + esc(f.chat_id) + "'" : "data-chat='" + f.chat_id + "'") + "><div class='t'><span class='" + (f.live ? "live-dot" : "") + "'>" + (acct ? "New account (same browser + IP as a banned account)" : esc(f.chat_id)) + "</span><span class='muted small'>" + ago(f.latest) + " ago</span></div>" +
              "<div>" + sev(f.severity) + kinds(f.kinds) + " <span class='pill'>" + f.n + " flags</span></div>" +
              "<div class='small'>" + f.users.map(who).join("<br>") + "</div></div>";
          }).join("");
      });
    },
    reports: function () {
      var st = (document.getElementById("rep-status") || {}).value || "open";
      api("/reports?status=" + st).then(function (r) {
        if (tab !== "reports") return;
        list.innerHTML = "<h2>Reports</h2><div class='filters'><select id='rep-status'>" +
          ["open", "actioned", "dismissed"].map(function (s) { return "<option" + (s === st ? " selected" : "") + ">" + s + "</option>"; }).join("") + "</select></div>" +
          (r.reports.length ? "" : "<p class='muted'>No " + st + " reports.</p>") +
          r.reports.map(function (x) {
            return "<div class='row" + (selected === "r" + x.report_id ? " sel" : "") + "' data-report='" + x.report_id + "'><div class='t'><strong>#" + x.report_id + " · " + esc(x.reason.replace(/_/g, " ")) + "</strong><span class='muted small'>" + time(x.created_at) + "</span></div>" +
              "<div class='small'>Reported: " + who(x.reported) + "</div><div class='small muted'>By: " + who(x.reporter) + "</div>" +
              (x.note ? "<div class='small'>“" + esc(x.note) + "”</div>" : "") + "</div>";
          }).join("");
        $("#rep-status").addEventListener("change", TABS.reports);
      });
    },
    search: function () {
      list.innerHTML = "<h2>Search all messages</h2><form class='filters' id='sf'>" +
        "<input type='search' name='q' placeholder='Words in the message'>" +
        "<input type='search' name='user' placeholder='" + (role === "admin" ? "User: fake name, id or an IP they used" : "User: fake name or id") + "'>" +
        (role === "admin" ? "<input type='search' name='ip' placeholder='Sent from IP'>" : "") +
        "<select name='flag'><option value=''>Any flag</option><option value='word_tier1'>Zero tolerance</option><option value='word_tier2'>Explicit</option><option value='word_tier3'>Mild harassment</option><option value='contact'>Contact sharing</option><option value='money'>Money</option><option value='age'>Possible under-18</option><option value='self_harm'>Self-harm</option></select>" +
        "<input type='date' name='from' title='From'><input type='date' name='to' title='To'><button class='btn blue'>Search</button></form><div id='sres'></div>";
      $("#sf").addEventListener("submit", function (e) {
        e.preventDefault();
        var p = new URLSearchParams(new FormData(e.target));
        var q = (p.get("q") || "").toLowerCase();
        $("#sres").innerHTML = "<p class='muted'>Searching…</p>";
        api("/search?" + p.toString()).then(function (r) {
          $("#sres").innerHTML = "<p class='muted small'>" + r.results.length + " results (scanned " + r.scanned + " messages)</p>" + r.results.map(function (m) {
            var t = esc(m.text);
            if (q) t = t.replace(new RegExp(esc(q).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), function (x) { return "<mark>" + x + "</mark>"; });
            return "<div class='row' data-chat='" + m.chat_id + "'><div class='t'><span class='small'>" + who(m.sender) + (m.ip ? " <span class='muted'>from " + esc(m.ip) + "</span>" : "") + "</span><span class='muted small'>" + time(m.sent_at) + "</span></div><div>" + t + (m.blocked ? " <span class='pill sev1'>blocked</span>" : "") + "</div></div>";
          }).join("");
        });
      });
    },
    history: function () {
      list.innerHTML = "<h2>All chats</h2><form class='filters' id='hf'><input type='search' name='user' placeholder='Internal user id (u_…)'><input type='date' name='from'><input type='date' name='to'><button class='btn blue'>Filter</button></form><div id='hres'></div>";
      function load(p) {
        api("/chats?" + (p || "")).then(function (r) {
          $("#hres").innerHTML = r.chats.map(function (c) {
            return "<div class='row' data-chat='" + c.chat_id + "'><div class='t'><span class='" + (c.live ? "live-dot" : "") + "'>" + esc(c.chat_id) + "</span><span class='muted small'>" + time(c.started_at) + " · " + c.messages + " msgs</span></div>" +
              "<div class='small'>A: " + who(c.user_a) + "</div><div class='small'>B: " + who(c.user_b) + "</div>" + (c.severity ? sev(c.severity) : "") + (c.end_reason ? " <span class='pill'>" + esc(c.end_reason.replace(/_/g, " ")) + "</span>" : "") + "</div>";
          }).join("") || "<p class='muted'>No chats.</p>";
        });
      }
      $("#hf").addEventListener("submit", function (e) { e.preventDefault(); load(new URLSearchParams(new FormData(e.target)).toString()); });
      load();
    },
    users: function () {
      list.innerHTML = "<h2>Users</h2><form class='filters' id='uf'><input type='search' name='q' placeholder='" + (role === "admin" ? "Fake name, id or IP address" : "Fake name or id") + "'><button class='btn blue'>Find</button></form>" +
        (role === "admin" ? "<p class='muted small'>Most recently active first.</p>" : "<p class='muted small'>Showing users with strikes or restrictions.</p>") + "<div id='ures'></div>";
      function load(q) {
        api("/users?q=" + encodeURIComponent(q || "")).then(function (r) {
          $("#ures").innerHTML = r.users.map(function (u) {
            return "<div class='row' data-user-row='" + esc(u.id) + "'>" + who(u) + (u.strikes ? " <span class='pill sev3'>" + u.strikes + " strikes</span>" : "") + "</div>";
          }).join("") || "<p class='muted'>No users.</p>";
        });
      }
      $("#uf").addEventListener("submit", function (e) { e.preventDefault(); load(e.target.q.value); });
      load("");
    },
    referrals: function () {
      api("/referrals").then(function (r) {
        list.innerHTML = "<h2>University referrals</h2><p class='muted small'>A referral needs a second admin to approve it before the evidence package can be exported.</p>" +
          (r.referrals.length ? "" : "<p class='muted'>No referrals yet.</p>") +
          r.referrals.map(function (x) {
            var acts = "";
            if (x.status === "pending" && x.requested_by !== r.me) acts = "<button class='btn red' data-ref='" + x.referral_id + "' data-verdict='approve'>Approve</button> <button class='btn' data-ref='" + x.referral_id + "' data-verdict='reject'>Reject</button>";
            else if (x.status === "pending") acts = "<span class='muted small'>Waiting for another admin to approve.</span>";
            if (x.status === "approved") acts = "<a class='btn blue' target='_blank' href='/api/admin/referrals/" + x.referral_id + "/evidence'>Open evidence package</a>";
            return "<div class='row'><div class='t'><strong>#" + x.referral_id + " · report <a href='#' data-report-link='" + x.report_id + "'>#" + x.report_id + "</a></strong><span class='pill'>" + x.status + "</span></div>" +
              "<div class='small'>Student: " + who(x.user) + "</div><div class='small'>To: " + esc(x.sent_to) + "</div>" +
              "<div class='small muted'>Requested by " + who(x.requested_by_who) + " · " + time(x.created_at) + (x.approved_by_who ? "<br>" + (x.status === "approved" ? "Approved" : "Rejected") + " by " + who(x.approved_by_who) : "") + "</div><div class='bar'>" + acts + "</div></div>";
          }).join("");
      });
    },
    ipbans: function () {
      api("/ip-bans").then(function (r) {
        list.innerHTML = "<h2>IP bans (" + r.bans.length + ")</h2>" +
          "<p class='muted small'>Campus Wi-Fi and mobile networks put many students behind one IP address, so an IP ban can block innocent people. Prefer account bans (they also ban the device); use IP bans for short periods or for one person's home connection.</p>" +
          "<form class='filters' id='ipf'><input type='search' name='ip' placeholder='IP address to look up or ban' required><button class='btn blue'>Look up</button></form>" +
          (r.bans.length ? "" : "<p class='muted'>No active IP bans.</p>") +
          r.bans.map(function (b) {
            return "<div class='row' data-ip-row='" + esc(b.value) + "'><div class='t'><strong>" + esc(b.value) + "</strong><span class='muted small'>" + (b.until ? "until " + time(b.until) : "permanent") + "</span></div>" +
              "<div class='small'>" + (b.reason ? esc(b.reason) + " · " : "") + b.accounts_30d + " account(s) in 30 days" + (b.user ? " · from " + who(b.user) : "") + "</div>" +
              "<div class='bar'><button class='btn' data-ipunban='" + esc(b.value) + "'>Unban</button></div></div>";
          }).join("");
        $("#ipf").addEventListener("submit", function (e) { e.preventDefault(); openIp(e.target.ip.value.trim()); });
      });
    },
    log: function () {
      api("/log").then(function (r) {
        list.innerHTML = "<h2>Access log</h2><p class='muted small'>Every chat opened, search, decision and referral by staff (latest 500).</p>" +
          r.log.map(function (l) {
            return "<div class='row' style='cursor:default'><div class='t'><span>" + who(l.staff) + "</span><span class='muted small'>" + time(l.at) + "</span></div><div class='small'><strong>" + esc(l.action.replace(/_/g, " ")) + "</strong> " + esc(l.target || "") + " <span class='muted'>" + esc(l.detail || "") + "</span></div></div>";
          }).join("");
      });
    }
  };

  // ---------- detail: a chat ----------
  function openChat(id) {
    selected = id; clearInterval(chatTimer);
    highlight();
    api("/chats/" + encodeURIComponent(id)).then(function (r) {
      if (!r.ok) { detail.innerHTML = "<p>Chat not found.</p>"; return; }
      var c = r.chat;
      openChatState = { id: id, last: 0, live: c.live, a: c.user_a.id };
      detail.innerHTML = "<h2>" + (c.live ? "<span class='live-dot'></span>" : "") + "Chat " + esc(c.chat_id) + "</h2>" +
        "<table class='kv'><tr><td>Person A</td><td>" + who(c.user_a) + "</td></tr><tr><td>Person B</td><td>" + who(c.user_b) + "</td></tr>" +
        "<tr><td>Started</td><td>" + time(c.started_at) + "</td></tr><tr><td>Ended</td><td>" + (c.ended_at ? time(c.ended_at) + " (" + esc((c.end_reason || "").replace(/_/g, " ")) + ")" : c.live ? "Live now" : "—") + "</td></tr>" +
        (r.reports && r.reports.length ? "<tr><td>Reports</td><td>" + r.reports.map(function (x) { return "<a href='#' data-report-link='" + x.report_id + "'>#" + x.report_id + " " + esc(x.reason.replace(/_/g, " ")) + "</a> (" + x.status + ")"; }).join(", ") + "</td></tr>" : "") + "</table>" +
        "<div class='bar'>" + (c.live ? "<button class='btn red' data-endchat='" + esc(c.chat_id) + "'>End this chat</button>" : "") +
        "<button class='btn orange' data-quick='suspend' data-uid='" + esc(c.user_a.id) + "'>Suspend A</button><button class='btn orange' data-quick='suspend' data-uid='" + esc(c.user_b.id) + "'>Suspend B</button>" +
        "<button class='btn' data-reviewed='" + esc(c.chat_id) + "'>Mark flags reviewed</button></div>" +
        "<div class='msgs' id='msgs'></div>" + (c.live ? "<p class='muted small'>Live: new messages appear automatically.</p>" : "");
      addMsgs(r.messages);
      if (c.live) chatTimer = setInterval(pollChat, 2000);
    });
  }
  function addMsgs(ms) {
    var box = $("#msgs"); if (!box || !openChatState) return;
    var atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    ms.forEach(function (m) {
      openChatState.last = Math.max(openChatState.last, m.msg_id);
      var d = document.createElement("div");
      var side = m.sender === openChatState.a ? "A" : "B";
      d.className = "m " + side + (m.flags.length ? " flagged" : "") + (m.blocked ? " blocked" : "");
      d.innerHTML = "<div><strong>" + side + "</strong><div class='time'>" + hm(m.sent_at) + "</div>" + (m.ip ? "<div class='time'>" + esc(m.ip) + "</div>" : "") + "</div><div class='txt'>" + esc(m.text) + (m.flags.length ? "<div>" + kinds(m.flags) + (m.blocked ? "<span class='pill sev1'>not delivered</span>" : "") + "</div>" : "") + "</div>";
      box.appendChild(d);
    });
    if (!box.children.length) box.innerHTML = "<p class='muted'>No messages.</p>";
    if (atBottom || ms.length === box.children.length) box.scrollTop = box.scrollHeight;
  }
  function pollChat() {
    if (!openChatState) return;
    var s = openChatState;
    api("/chats/" + encodeURIComponent(s.id) + "?after=" + s.last).then(function (r) {
      if (openChatState !== s) return;
      addMsgs(r.messages);
      if (!r.chat.live) { clearInterval(chatTimer); var p = document.createElement("p"); p.className = "note"; p.textContent = "This chat has ended (" + (r.chat.end_reason || "").replace(/_/g, " ") + ")."; detail.appendChild(p); }
    });
  }

  // ---------- detail: a report ----------
  function openReport(id) {
    selected = "r" + id; clearInterval(chatTimer); openChatState = null;
    highlight();
    api("/reports/" + id).then(function (r) {
      var x = r.report, s = r.snapshot;
      var refBtn = role === "admin" && !r.referrals.some(function (f) { return f.status !== "rejected"; })
        ? "<div class='note danger'><strong>Refer to the university</strong><div class='bar'><input type='text' id='ref-to' placeholder='e.g. Sexual Harassment Complaint Committee' style='flex:1'><button class='btn red' data-refer='" + x.report_id + "'>Request referral</button></div><div class='small muted'>A second admin must approve before the evidence package can be exported.</div></div>"
        : r.referrals.map(function (f) { return "<div class='note'>Referral #" + f.referral_id + ": " + f.status + " · to " + esc(f.sent_to) + "</div>"; }).join("");
      detail.innerHTML = "<h2>Report #" + x.report_id + " · " + esc(x.reason.replace(/_/g, " ")) + " <span class='pill'>" + x.status + "</span></h2>" +
        "<table class='kv'><tr><td>Reported student</td><td>" + who(x.reported) + "</td></tr><tr><td>Reported by</td><td>" + who(x.reporter) + "</td></tr>" +
        "<tr><td>When</td><td>" + time(x.created_at) + "</td></tr><tr><td>Note</td><td>" + (esc(x.note) || "—") + "</td></tr>" +
        "<tr><td>Chat</td><td><a href='#' data-chat-link='" + esc(x.chat_id) + "'>" + esc(x.chat_id) + "</a></td></tr>" +
        "<tr><td>Evidence check</td><td>" + (r.hash_ok ? "✅ Transcript unchanged since the report" : "⚠️ Transcript does not match its hash") + "<div class='small muted' style='word-break:break-all'>" + esc(x.snapshot_hash) + "</div></td></tr></table>" +
        "<h3>Transcript (frozen when reported)</h3><div class='msgs'>" + (s.messages || []).map(function (m) {
          var acc = m.sender === x.reported.id;
          return "<div class='m " + (acc ? "A" : "B") + (m.filter_tier ? " flagged" : "") + (m.blocked ? " blocked" : "") + "'><div><strong>" + (acc ? "Reported" : "Reporter") + "</strong><div class='time'>" + hm(m.sent_at) + "</div></div><div class='txt'>" + esc(m.text) + (m.blocked ? " <span class='pill sev1'>not delivered</span>" : "") + "</div></div>";
        }).join("") + "</div>" +
        "<h3>History of the reported student</h3>" +
        "<div class='small'>" + (r.history.reports_against.length) + " report(s) against them: " + r.history.reports_against.map(function (h) { return "#" + h.report_id + " " + esc(h.reason.replace(/_/g, " ")) + " (" + h.status + ")"; }).join(", ") + "</div>" +
        "<div class='small'>" + r.history.actions.map(function (a) { return time(a.created_at) + ": " + esc(a.decision.replace(/_/g, " ")) + (a.detail ? " – " + esc(a.detail) : ""); }).join("<br>") + "</div>" +
        (x.status === "open" ? "<h3>Decision</h3><div class='bar'><input type='text' id='dec-note' placeholder='Note (optional)' style='flex:1'></div><div class='bar'>" +
          "<button class='btn' data-decide='dismiss' data-rid='" + x.report_id + "'>Dismiss</button>" +
          "<button class='btn' data-decide='warn' data-rid='" + x.report_id + "'>Warn</button>" +
          "<input type='number' id='dec-days' value='7' min='1' max='365' style='width:70px'> days <button class='btn orange' data-decide='temp_ban' data-rid='" + x.report_id + "'>Temporary ban</button>" +
          (role === "admin" ? "<button class='btn red' data-decide='perm_ban' data-rid='" + x.report_id + "'>Permanent ban</button>" : "") + "</div>" : "") +
        refBtn;
    });
  }

  // ---------- detail: a user ----------
  function openUser(id) {
    selected = "u" + id; clearInterval(chatTimer); openChatState = null;
    highlight();
    api("/users/" + encodeURIComponent(id)).then(function (r) {
      if (!r.ok) { detail.innerHTML = "<p>User not found.</p>"; return; }
      var u = r.user, dv = r.device;
      var html = "<h2>" + esc(u.alias) + " <span class='muted small'>" + esc(u.id) + "</span>" + (u.role && u.role !== "student" ? " <span class='pill'>" + esc(u.role) + "</span>" : "") + "</h2>" +
        "<table class='kv'><tr><td>Status</td><td class='status-" + u.status + "'>" + esc(u.status) + (u.status === "banned" ? (u.banned_until ? " until " + time(u.banned_until) : " (permanent)") : "") + (u.ban_reason ? " – " + esc(u.ban_reason) : "") + "</td></tr>" +
        "<tr><td>Strikes</td><td>" + u.strikes + "</td></tr><tr><td>Created</td><td>" + time(u.created_at) + "</td></tr><tr><td>Last seen</td><td>" + time(u.last_seen_at) + "</td></tr>" +
        "<tr><td>Flags</td><td>" + (r.flags.map(function (f) { return "<span class='pill" + (f.kind === "ban_evasion" ? " sev1" : "") + "'>" + esc(f.kind === "ban_evasion" ? "possible ban evasion" : f.kind.replace(/_/g, " ")) + " × " + f.n + "</span>"; }).join("") || "—") +
          (r.flags.some(function (f) { return f.kind === "ban_evasion"; }) ? " <button class='btn' data-reviewed='acct:" + esc(u.id) + "'>Mark reviewed</button>" : "") + "</td></tr>" +
        (dv ? "<tr><td>Device ID</td><td class='small'>" + esc(dv.device_id || "—") + (dv.device_banned ? " <span class='pill sev1'>device banned</span>" : "") + "</td></tr><tr><td>Browser</td><td class='small'>" + esc(dv.user_agent || "—") + "</td></tr><tr><td>First IP</td><td>" + esc(dv.first_ip || "—") + "</td></tr>" : "") + "</table>";
      if (u.role === "student" || !u.role) {
        html += "<h3>Actions</h3><div class='bar'><input type='text' id='ua-note' placeholder='Reason (optional)' style='flex:1'></div><div class='bar'>" +
          "<button class='btn' data-uact='warn' data-uid='" + esc(u.id) + "'>Warn</button><button class='btn orange' data-uact='suspend' data-uid='" + esc(u.id) + "'>Suspend</button>" +
          "<input type='number' id='ua-days' value='7' min='1' max='365' style='width:70px'> days <button class='btn orange' data-uact='temp_ban' data-uid='" + esc(u.id) + "'>Temporary ban</button>" +
          (role === "admin" ? "<button class='btn red' data-uact='perm_ban' data-uid='" + esc(u.id) + "'>Permanent ban</button><button class='btn' data-uact='unban' data-uid='" + esc(u.id) + "'>Lift ban / suspension</button>" : "") + "</div>" +
          "<p class='muted small'>A ban covers the account and its device ID. To also block the network, ban an IP below.</p>";
      }
      if (r.ips) {
        html += "<h3>IP addresses (" + r.ips.length + ")</h3><table class='kv'>" + r.ips.map(function (x) {
          var shared = x.accounts_30d > 1 ? " <span class='pill sev3'>" + x.accounts_30d + " accounts in 30 days</span>" : "";
          var act = x.banned ? "<span class='pill sev1'>banned" + (x.ban_until ? " until " + time(x.ban_until) : "") + "</span> <button class='btn' data-ipunban='" + esc(x.ip) + "'>Unban</button>"
            : "<button class='btn red' data-ipban='" + esc(x.ip) + "' data-uid='" + esc(u.id) + "' data-n='" + x.accounts_30d + "'>Ban IP</button>";
          return "<tr><td><a href='#' data-ip='" + esc(x.ip) + "'>" + esc(x.ip) + "</a></td><td class='small'>" + time(x.first_seen) + " → " + time(x.last_seen) + " · " + x.hits + " connections" + shared + "<div class='bar'>" + act + "</div></td></tr>";
        }).join("") + "</table>";
      }
      if (r.linked) {
        html += "<h3>Linked accounts (" + r.linked.length + ")</h3><p class='muted small'>Other accounts with the same device, browser fingerprint or an IP address in common. A shared IP alone is weak evidence (campus Wi-Fi, mobile networks).</p>" +
          (r.linked.map(function (l) { return "<div class='small'>" + who(l) + " " + l.why.map(function (w) { return "<span class='pill" + (w === "same device" ? " sev2" : "") + "'>" + esc(w) + "</span>"; }).join("") + "</div>"; }).join("") || "<p class='muted small'>None</p>");
      }
      html += "<h3>Reports against (" + r.reports_against.length + ")</h3>" + r.reports_against.map(function (x) { return "<div class='small'><a href='#' data-report-link='" + x.report_id + "'>#" + x.report_id + "</a> " + esc(x.reason.replace(/_/g, " ")) + " · " + x.status + " · " + time(x.created_at) + "</div>"; }).join("") +
        "<h3>Reports made (" + r.reports_made.length + ")</h3>" + r.reports_made.map(function (x) { return "<div class='small'><a href='#' data-report-link='" + x.report_id + "'>#" + x.report_id + "</a> " + esc(x.reason.replace(/_/g, " ")) + " · " + x.status + "</div>"; }).join("") +
        "<h3>Action history</h3>" + (r.actions.map(function (a) { return "<div class='small'>" + time(a.created_at) + ": <strong>" + esc(a.decision.replace(/_/g, " ")) + "</strong>" + (a.detail ? " – " + esc(a.detail) : "") + "</div>"; }).join("") || "<p class='muted small'>None</p>") +
        "<h3>Chats (" + r.chats.length + ")</h3>" + r.chats.map(function (c) { return "<div class='row' data-chat='" + c.chat_id + "'><div class='t'><span class='" + (c.live ? "live-dot" : "") + "'>" + esc(c.chat_id) + "</span><span class='muted small'>" + time(c.started_at) + " · " + c.messages + " msgs</span></div><div class='small'>With " + esc(c.peer.alias || c.peer.id) + " " + sev(c.severity) + "</div></div>"; }).join("");
      detail.innerHTML = html;
    });
  }

  // ---------- detail: an IP address ----------
  function openIp(ip) {
    selected = "ip" + ip; clearInterval(chatTimer); openChatState = null;
    api("/ip/" + encodeURIComponent(ip)).then(function (r) {
      var b = r.ban && (!r.ban.until || r.ban.until > Date.now()) ? r.ban : null;
      detail.innerHTML = "<h2>IP " + esc(ip) + "</h2>" +
        "<p>" + r.accounts_30d + " account(s) used this IP in the last 30 days, " + r.accounts.length + " in total.</p>" +
        (b ? "<div class='note danger'>Banned " + (b.until ? "until " + time(b.until) : "permanently") + (b.reason ? " – " + esc(b.reason) : "") + " <button class='btn' data-ipunban='" + esc(ip) + "'>Unban</button></div>"
          : "<div class='bar'><button class='btn red' data-ipban='" + esc(ip) + "' data-n='" + r.accounts_30d + "'>Ban this IP</button></div>") +
        "<h3>Accounts seen on this IP</h3>" + r.accounts.map(function (a) { return "<div class='small'>" + who(a.user) + " <span class='muted'>" + time(a.first_seen) + " → " + time(a.last_seen) + " · " + a.hits + "×</span></div>"; }).join("");
    });
  }

  // Ban an IP after showing how many other people it would affect.
  function banIp(ip, uid, n) {
    var warn = n > 1 ? "\n\nWARNING: " + n + " different accounts used this IP in the last 30 days. If it is campus Wi-Fi or a mobile network, banning it blocks ALL of them." : "";
    var days = prompt("Ban IP " + ip + " for how many days? (0 = permanent)" + warn, n > 1 ? "1" : "30");
    if (days === null) return;
    var reason = prompt("Reason (optional):", "") || "";
    api("/ip-bans", { ip: ip, days: Number(days) || 0, reason: reason, user_id: uid || null }).then(function (r) {
      if (!r.ok) return msg("Failed: " + r.error);
      if (r.kicked) msg(r.kicked + " connected user(s) were removed.");
      if (uid) openUser(uid); else openIp(ip);
      if (tab === "ipbans") TABS.ipbans();
    });
  }

  function highlight() {
    list.querySelectorAll(".row").forEach(function (r) {
      var k = r.dataset.chat || (r.dataset.report ? "r" + r.dataset.report : "");
      r.classList.toggle("sel", !!k && k === selected);
    });
  }

  // ---------- clicks ----------
  document.addEventListener("click", function (e) {
    var t = e.target.closest("[data-ipban],[data-ipunban],[data-ip],[data-ip-row],[data-user],[data-chat-link],[data-report-link],[data-endchat],[data-quick],[data-reviewed],[data-decide],[data-refer],[data-uact],[data-ref],[data-chat],[data-report],[data-user-row]");
    if (!t) return;
    var d = t.dataset;
    if (d.ipban) { e.stopPropagation(); return banIp(d.ipban, d.uid, Number(d.n || 0)); }
    if (d.ipunban) {
      e.stopPropagation();
      if (!confirm("Lift the ban on IP " + d.ipunban + "?")) return;
      api("/ip-bans/remove", { ip: d.ipunban }).then(function () { if (tab === "ipbans") TABS.ipbans(); if (selected && selected.indexOf("u") === 0) openUser(selected.slice(1)); else openIp(d.ipunban); });
      return;
    }
    if (d.ip) { e.preventDefault(); return openIp(d.ip); }
    if (d.ipRow) return openIp(d.ipRow);
    if (d.user) { e.preventDefault(); e.stopPropagation(); return openUser(d.user); }
    if (d.userRow) return openUser(d.userRow);
    if (d.chatLink) { e.preventDefault(); return openChat(d.chatLink); }
    if (d.reportLink) { e.preventDefault(); return openReport(d.reportLink); }
    if (d.endchat) { if (confirm("End this chat for both people?")) api("/chats/" + d.endchat + "/end", {}).then(function () { openChat(d.endchat); }); return; }
    if (d.quick) { if (confirm("Suspend this user now? They are removed from chat until an admin lifts it.")) api("/users/" + d.uid + "/action", { decision: "suspend", note: "Suspended from chat view" }).then(function (r) { if (!r.ok) msg(r.error); else if (openChatState) openChat(openChatState.id); }); return; }
    if (d.reviewed) { api("/flags/review", { chat_id: d.reviewed }).then(function () { if (tab === "flags") TABS.flags(); }); return; }
    if (d.decide) {
      var names = { dismiss: "dismiss this report", warn: "warn the student", temp_ban: "ban the student temporarily", perm_ban: "PERMANENTLY ban the student" };
      if (!confirm("Are you sure you want to " + names[d.decide] + "?")) return;
      api("/reports/" + d.rid + "/decision", { decision: d.decide, days: Number(($("#dec-days") || {}).value || 7), note: ($("#dec-note") || {}).value || "" })
        .then(function (r) { if (!r.ok) msg("Failed: " + r.error); openReport(d.rid); if (tab === "reports") TABS.reports(); });
      return;
    }
    if (d.refer) {
      var to = $("#ref-to").value.trim();
      if (!to) { msg("Enter who will receive the referral."); return; }
      if (!confirm("Request a referral of this student to: " + to + "?\nAnother admin must approve it.")) return;
      api("/reports/" + d.refer + "/refer", { sent_to: to }).then(function (r) { if (!r.ok) msg("Failed: " + r.error); openReport(d.refer); });
      return;
    }
    if (d.ref) {
      if (!confirm((d.verdict === "approve" ? "Approve" : "Reject") + " this referral?")) return;
      api("/referrals/" + d.ref + "/" + d.verdict, {}).then(function (r) { if (!r.ok) msg("Failed: " + r.error); TABS.referrals(); });
      return;
    }
    if (d.uact) {
      if (!confirm("Apply '" + d.uact.replace(/_/g, " ") + "' to this user?")) return;
      api("/users/" + d.uid + "/action", { decision: d.uact, days: Number($("#ua-days").value || 7), note: $("#ua-note").value }).then(function (r) { if (!r.ok) msg("Failed: " + r.error); openUser(d.uid); });
      return;
    }
    if (d.chat) return openChat(d.chat);
    if (d.report) return openReport(d.report);
  });

  // ---------- badges ----------
  function stats() {
    api("/stats").then(function (s) {
      $("#b-live").textContent = s.chats || "";
      $("#b-flags").textContent = s.open_flags || "";
      $("#b-reports").textContent = s.open_reports || "";
      $("#b-ref").textContent = s.pending_referrals || "";
      $("#me").textContent = s.online + " online · " + s.searching + " searching · " + s.chats_today + " chats today";
    });
  }

  api("/me").then(function (r) {
    if (!r.ok) {
      document.querySelector(".layout").hidden = true; document.querySelector(".top").hidden = true; $("#denied").hidden = false;
      $("#login").addEventListener("submit", function (e) {
        e.preventDefault();
        fetch("/api/staff/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: e.target.username.value, password: e.target.password.value }) })
          .then(function (x) { return x.json(); }).then(function (x) {
            if (x.ok) return location.reload();
            $("#login-err").textContent = x.error === "slow_down" ? "Too many attempts. Wait 15 minutes." : "Wrong username or password.";
          });
      });
      return;
    }
    $("#logout").addEventListener("click", function () { fetch("/api/auth/logout", { method: "POST" }).then(function () { location.reload(); }); });
    role = r.role;
    document.title = r.appName + " – Admin";
    $("#app-name").textContent = r.appName + " · " + (role === "admin" ? "Admin" : "Moderator");
    if (role !== "admin") document.querySelectorAll(".admin-only").forEach(function (b) { b.hidden = true; });
    setTab("live");
    stats(); setInterval(stats, 5000);
  });
})();
