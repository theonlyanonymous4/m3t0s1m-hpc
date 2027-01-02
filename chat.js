// Delphyn chat (m3t0s1m-hpc.com/#chat). Talks to the chat Pi's API (data-api on #chat). Every model or user text goes
// in with textContent, never as HTML. The device id, consent and past chats stay in this browser.
//
// Access (user 2026-12-31): no code needed. The page makes a random device id; each device gets an hour at a time.
// When the hour is up, the answers under way finish, then a 10-minute pause (lifted early once nobody else waits).
// The strip above the chat shows what the chat computer is doing (model loading, queue) and the time left.
//
// Two modes (user 2026-12-31):
//   chat     one model; follow-ups continue the chat
//   compare  the same question to several models, side by side; follow-ups stay in compare mode and each model keeps
//            its own side of the conversation
// Every answer can be rated on its own (good, bad, "I don't know" would be better, wrong lines marked, a better answer
// written, or discussed: "I suspect -z is made up" is checked against the man pages and the model replies). A
// comparison can also be judged as a whole (best, none good, "I don't know" beats all, about the same).
(function () {
  var root = document.getElementById("chat");
  if (!root) return;
  var API = root.dataset.api || "";
  var $ = function (s) { return root.querySelector(s); };
  var KC = "delphyn-chat-code", KOK = "delphyn-chat-consent", KM = "delphyn-chat-model", KH = "delphyn-chat-history",
      KS = "delphyn-chat-seen", KD = "delphyn-chat-device", MAXH = 30;
  var MODELS = [], busy = false, LOCK = null, DEV = "", GEN = 0, ACTIVE = [], WIN = null;
  try { DEV = localStorage.getItem(KD) || ""; } catch (e) {}
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(DEV)) {
    var rb = new Uint8Array(16); crypto.getRandomValues(rb);
    DEV = Array.prototype.map.call(rb, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
    try { localStorage.setItem(KD, DEV); } catch (e) {}
  }
  // the session: chat mode uses msgs; compare mode uses threads (model id -> messages) and turns (for the history)
  var S = null;

  function el(tag, cls, text) { var e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
  function uid() { return (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/[^\w-]/g, "").slice(0, 36); }
  function code() { return ($("#c-code").value || "").trim(); }
  // typing signs for the message being written (real key presses only): the server flags messages nobody typed, so
  // automated chats count less in training (user 2026-12-31)
  var TY = { keys: 0, t0: 0, pasted: false };
  root.addEventListener("keydown", function (e) { if (e.isTrusted && e.target.tagName === "TEXTAREA") { if (!TY.keys) TY.t0 = Date.now(); TY.keys++; } });
  root.addEventListener("paste", function (e) { if (e.isTrusted && e.target.tagName === "TEXTAREA") TY.pasted = true; });
  function typing() { var t = { keys: TY.keys, ms: TY.keys ? Date.now() - TY.t0 : 0, pasted: TY.pasted }; TY = { keys: 0, t0: 0, pasted: false }; return t; }
  function who() { return code() ? { code: code() } : { device: DEV }; }  // an invite code if given, else the device id
  // an answer under way is stopped on the server when the page goes (reload, close) or New chat is pressed, so the
  // model is free at once (user 2026-12-31: a reload left the old answer running and the page queued behind it).
  // text/plain: a beacon to another origin may not ask for a CORS preflight
  function cancelLive() {
    if (!ACTIVE.length) return;
    try { navigator.sendBeacon(API + "/api/cancel", new Blob([JSON.stringify(who())], { type: "text/plain" })); } catch (e) {}
  }
  window.addEventListener("pagehide", cancelLive);
  function mins(s) { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ":" + ("0" + s % 60).slice(-2); }
  // a progress bar: frac 0..1, or null for "working, length unknown"
  function bar(b, frac) {
    b.hidden = false; b.classList.toggle("c-indet", frac == null);
    b.firstChild.style.width = frac == null ? "" : Math.round(100 * Math.min(1, frac)) + "%";
  }
  function status(t, bad) { var s = $("#c-status"); s.textContent = t; s.className = "mut" + (bad ? " c-bad" : ""); }
  function model(id) { return MODELS.filter(function (m) { return m.id === id; })[0] || { id: id, name: id }; }
  function label(m) {
    return m.name + (m.recommended ? " \u2605" : "") + (m.quant ? " \u00b7 " + m.quant : "") + (m.size_gb ? " \u00b7 " + m.size_gb + " GB" : "");
  }
  function setBusy(b) { busy = b; $("#c-send").disabled = b || !!LOCK; $("#c-mode").disabled = b; }

  // the reply as plain text, with ``` blocks shown as code (still text only)
  function renderText(box, text) {
    box.textContent = "";
    text.split(/```/).forEach(function (part, i) {
      if (i % 2) { var p = el("pre", "c-code"); p.textContent = part.replace(/^[\w+#-]*\n/, ""); box.appendChild(p); }
      else if (part.trim()) box.appendChild(el("div", "c-text", part.replace(/^\n+|\n+$/g, "")));
    });
  }

  // ---- models ---------------------------------------------------------------------------------------------------
  // models grouped by release (user 2026-12-31): newest first (v0.3, v0.2, v0.1), then the base models; inside each group
  // by memory, smallest first (Nano 4 GB, Micro 8 GB, Mini 16 GB, then the file size)
  var TIER = { Nano: 0, Micro: 1, Mini: 2, Ultra: 3 };
  function byMemory() {
    return MODELS.slice().sort(function (a, b) {
      return ((TIER[a.tier] != null ? TIER[a.tier] : 9) - (TIER[b.tier] != null ? TIER[b.tier] : 9))
        || ((a.size_gb || 0) - (b.size_gb || 0)) || String(a.name).localeCompare(String(b.name));
    });
  }
  function groups() {
    var vs = {};
    MODELS.forEach(function (m) { if (m.kind !== "base" && m.version) vs[m.version] = 1; });
    var out = [];  // newest release first (user 2026-12-31), the base models last
    Object.keys(vs).sort(function (a, b) {
      var x = a.slice(1).split(".").map(Number), y = b.slice(1).split(".").map(Number);
      return y[0] - x[0] || y[1] - x[1];
    }).forEach(function (v) {
      out.push({ name: "Delphyn " + v + " (\u2605 recommended version)", test: function (m) { return m.kind !== "base" && m.version === v; } });
    });
    out.push({ name: "Other", test: function (m) { return m.kind !== "base" && !m.version; } });
    out.push({ name: "Base models (before Delphyn training)", test: function (m) { return m.kind === "base"; } });
    return out;
  }
  function fillSelect(sel, withSame) {
    sel.textContent = "";
    if (withSame) sel.appendChild(new Option("the same model (another try)", ""));
    groups().forEach(function (g) {
      var og = document.createElement("optgroup"); og.label = g.name;
      byMemory().forEach(function (m) { if (g.test(m)) og.appendChild(new Option(label(m), m.id)); });
      if (og.children.length) sel.appendChild(og);
    });
  }
  // the default comparison: the base model and every version (v0.1, v0.2 LoRA and full, ...) of the chosen model
  function lineup(id) {
    var m = model(id), out = [];
    MODELS.forEach(function (x) { if (x.kind === "base" && x.base === m.base) out.push(x.id); });
    MODELS.forEach(function (x) { if (x.kind === "delphyn" && (m.family ? x.family === m.family : x.base === m.base)) out.push(x.id); });
    return out;
  }
  function fillPicker(chosen) {
    var box = $("#c-cmplist"); box.textContent = "";
    groups().forEach(function (g) {
      var ms = byMemory().filter(g.test); if (!ms.length) return;
      box.appendChild(el("div", "c-grp", g.name.replace(/ \(\u2605.*\)$/, "")));
      ms.forEach(function (m) {
        var l = el("label", "c-chk"), c = document.createElement("input"); c.type = "checkbox"; c.value = m.id; c.checked = chosen.indexOf(m.id) >= 0;
        l.appendChild(c); l.appendChild(document.createTextNode(" " + label(m))); box.appendChild(l);
      });
    });
  }
  function picked() { return Array.prototype.map.call(root.querySelectorAll("#c-cmplist input:checked"), function (c) { return c.value; }); }
  function noticeNew(ms) {
    var seen = null; try { seen = JSON.parse(localStorage.getItem(KS) || "null"); } catch (e) {}
    try { localStorage.setItem(KS, JSON.stringify(ms.map(function (m) { return m.id; }))); } catch (e) {}
    if (!seen) return;
    var fresh = ms.filter(function (m) { return seen.indexOf(m.id) < 0; });
    if (!fresh.length) return;
    $("#c-newmodels").hidden = false;
    $("#c-newmodels span").textContent = "New in the chat: " + fresh.map(function (m) { return m.name; }).join(", ") + ". ";
  }
  function loadModels() {
    if (!API) return;
    fetch(API + "/api/models").then(function (r) { return r.json(); }).then(function (ms) {
      var keep = $("#c-pick").value, chosen = picked();
      noticeNew(ms); MODELS = ms; fillSelect($("#c-pick"), false);
      var saved = ""; try { saved = localStorage.getItem(KM) || ""; } catch (e) {}
      var loaded = ms.filter(function (m) { return m.loaded; })[0], want = keep || saved;
      $("#c-pick").value = model(want).kind ? want : (loaded ? loaded.id : ms[0].id);
      fillPicker(chosen.length ? chosen : lineup($("#c-pick").value));
      $("#c-model").textContent = model($("#c-pick").value).name;
      var nn = $("#c-log .c-newnote"); if (nn && S && S.mode === "chat" && !S.msgs.length) nn.textContent = nn.textContent.replace(/^New chat with [^.]*/, "New chat with " + model($("#c-pick").value).name);
    }).catch(function () {});
  }
  // the status strip: what the chat computer is doing, and this device's time
  function health() {
    var t = $("#c-bartext"), pb = $("#c-barprog");
    if (!API) { t.textContent = "Chat is offline."; return; }
    fetch(API + "/api/status?device=" + encodeURIComponent(DEV), { cache: "no-store" }).then(function (r) { return r.json(); }).then(function (h) {
      var parts = ["Online"];
      if (h.loading) { parts.push("loading " + h.loading.model + " (" + h.loading.elapsed_s + " of about " + h.loading.estimate_s + " s)"); bar(pb, h.loading.done); }
      else { pb.hidden = true; if (h.loaded) parts.push("loaded: " + h.loaded); }
      parts.push(h.busy ? "answering" + (h.queue ? ", " + h.queue + " waiting" : "") : "idle");
      var y = h.you || {};
      if (code()) y = WIN || {};  // invite codes: the window the last answer reported (the status check knows devices only)
      if (y.state === "active") parts.push("your time: " + mins(y.window_left) + " left");
      else if (y.state === "cooldown") parts.push("paused: " + mins(y.cooldown_left) + " left");
      else parts.push("you have 1 hour per session");
      t.textContent = parts.join(" \u00b7 ");
      if (y.state === "cooldown" && !code()) lock(y.cooldown_left); else if (LOCK && !code()) unlock();
    }).catch(function () { t.textContent = "Chat is offline right now."; pb.hidden = true; });
  }
  // the pause after an hour: input is locked until it ends (the strip checks every few seconds; others may finish first)
  function lock(left) {
    var until = Date.now() + 1000 * left, box = $("#c-lock");
    box.hidden = false; $("#c-in").disabled = true; $("#c-send").disabled = true;
    if (LOCK) clearInterval(LOCK.tick);
    LOCK = { until: until, tick: setInterval(function () {
      var s = (LOCK.until - Date.now()) / 1000;
      box.textContent = "Your hour is up: a 10-minute pause so others can use the model. You can continue in " + mins(s) +
        ", after anyone waiting then. Your chats are kept.";
      if (s <= 0) { if (code()) { WIN = null; unlock(); } else health(); }
    }, 1000), poll: LOCK && LOCK.poll || setInterval(health, 15000) };
  }
  function unlock() {
    if (!LOCK) return;
    clearInterval(LOCK.tick); clearInterval(LOCK.poll); LOCK = null;
    $("#c-lock").hidden = true; $("#c-in").disabled = false; if (!busy) $("#c-send").disabled = false;
  }

  // ---- talking to the server --------------------------------------------------------------------------------------
  // one streamed answer into box; done(text, flags) (text null on error)
  function ask(opt, box, done) {
    var body = JSON.stringify(Object.assign(who(), { conv: S.id, messages: opt.history, model: opt.model, alt: !!opt.alt,
                                compare: S.mode === "compare", critique: !!opt.critique, about: opt.about, cmp_turn: opt.cmpTurn,
                                typing: opt.typing || { keys: 0, ms: 0, pasted: false } }));
    var text = "", out = el("div"), meta = el("div", "mut c-meta", "Waiting\u2026"), pb = el("div", "c-prog");
    pb.appendChild(el("i")); bar(pb, null);
    box.appendChild(out); box.appendChild(meta); box.appendChild(pb);
    var poll = setInterval(health, 4000);  // the strip follows the work while this answer runs
    function step(t, frac) { meta.textContent = t; bar(pb, frac); }
    function end() { clearInterval(poll); pb.remove(); health(); }
    // an answer always ends: done, error, a dropped connection, or "New chat" (which cancels it); done() runs once,
    // and not at all after "New chat" (so a comparison doesn't carry on into the new chat)
    var ctl = window.AbortController ? new AbortController() : null, gen = GEN, finished = false, cb = done;
    if (ctl) ACTIVE.push(ctl);
    done = function (t, f) {
      if (finished) return; finished = true;
      ACTIVE = ACTIVE.filter(function (c) { return c !== ctl; });
      if (gen === GEN) cb(t, f);
    };
    fetch(API + "/api/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: body,
                               signal: ctl ? ctl.signal : undefined }).then(function (r) {
      if (!r.ok) return r.json().then(function (j) {
        if (j.state === "cooldown") lock(j.cooldown_left || 600);
        throw new Error(j.error || r.status);
      });
      var rd = r.body.getReader(), dec = new TextDecoder(), buf = "";
      function pump() {
        return rd.read().then(function (x) {
          if (x.done) { if (!finished) throw new Error("the connection closed before the answer finished; please send it again"); return; }
          buf += dec.decode(x.value, { stream: true });
          var evs = buf.split("\n\n"); buf = evs.pop();
          evs.forEach(function (e) {
            var k = (e.match(/^event: (\w+)/m) || [])[1], dm = e.match(/^data: (.*)$/m), d = dm ? JSON.parse(dm[1]) : {};
            if (k === "queue") step(d.ahead ? "In line: " + d.ahead + " ahead of you" + (d.swap ? " (then " + model(opt.model).name + " is loaded)" : "") + "\u2026" : "Starting\u2026", 0);
            else if (k === "loading") step("Loading " + d.model + ": " + Math.round(100 * d.done) + "% (" + d.elapsed_s + " of about " + d.estimate_s + " s; one model runs at a time)", d.done);
            else if (k === "check") showCheck(box, out, d);
            else if (k === "searching") step("Searching the docs\u2026", null);
            else if (k === "reading") step("Reading the docs it found: " + Math.round(100 * d.done) + "%", d.done);
            else if (k === "window") { WIN = d; WIN.at = Date.now(); }
            else if (k === "token") { text += d.t; renderText(out, text); step("Writing\u2026", Math.min(0.95, text.length / 2400)); }
            else if (k === "done") { end(); meta.textContent = d.seconds + " s"; done(text, d.flags || []); }
            else if (k === "error") throw new Error(d.error);
          });
          return pump();
        });
      }
      return pump();
    }).catch(function (e) {
      end();
      meta.textContent = e.name === "AbortError" ? "Stopped (new chat)." : "Error: " + e.message;
      meta.className = "c-meta" + (e.name === "AbortError" ? " mut" : " c-bad"); done(null, []);
    });
  }
  function showCheck(box, before, d) {
    var c = el("div", "c-check");
    if (!d.command) c.textContent = "Man page check: no Debian man page found for the command, so the options could not be checked.";
    else if (d.incomplete_page) c.textContent = "Man page check: the search packs' copy of the " + d.command + " man page is incomplete, so this can't be checked yet.";
    else if (!d.checked.length) c.textContent = "Man page check (" + d.command + "): no options to check.";
    else {
      c.appendChild(el("div", null, "Man page check (" + d.command + "):"));
      d.checked.forEach(function (x) {
        c.appendChild(el("div", x.verdict === "real" ? "c-ok" : "c-bad",
          x.option + ": " + (x.verdict === "real" ? "real option" : "not in the man page (likely made up)")));
      });
    }
    box.insertBefore(c, before);
  }
  function given(mid, turn, cmpTurn) { return (mid || "round") + "|" + (cmpTurn != null ? "c" + cmpTurn : turn); }
  function fbLabel(data) {  // one piece of feedback in words (data as sent, or as /api/myfeedback returns it)
    var n = data.wrong && (data.wrong.length != null ? data.wrong.length : data.wrong);
    return data.rating ? { good: "Good", bad: "Bad", idk_better: "\u201cI don't know\u201d would be better" }[data.rating]
         : n ? n + " line" + (n > 1 ? "s" : "") + " marked wrong" : data.better ? "wrote a better answer"
         : data.best ? "picked " + model(data.best).name + " as best" : data.prefer ? "preferred answer " + data.prefer.toUpperCase()
         : data.verdict ? { none_good: "none good", idk_better_all: "\u201cI don't know\u201d beats all", tie: "about the same" }[data.verdict]
         : data.discussed ? "discussed it" : "";
  }
  function fbItems(mid, turn, cmpTurn) { return (S.fbx || {})[given(mid, turn, cmpTurn)] || []; }
  // everything given on one answer (or round): ratings, lines marked wrong, written answers, discussions with the
  // man-page check and the model's reply
  function fbBlock(box, items, skipNotes, ctx) {
    var seen = {}, out = [];
    items.forEach(function (f) { var k = JSON.stringify([f.rating, f.wrong, f.better, f.discussed, f.best, f.prefer, f.verdict]); if (!seen[k]) { seen[k] = 1; out.push(f); } });
    if (!out.length) return;
    var b = el("div", "c-panel"); b.appendChild(el("div", "c-head", "Your feedback"));
    out.forEach(function (f) {
      if (f.discussed) {
        if (skipNotes && skipNotes.indexOf(f.discussed) >= 0) return;  // already shown as part of the conversation
        b.appendChild(el("div", "c-msg c-you c-sub", f.discussed));
        if (f.check) { var hold = el("div"); b.appendChild(hold); showCheck(b, hold, f.check); }
        if (f.reply) {
          var r = el("div", "c-msg c-bot c-sub"), o = el("div"), rm = f.model || (ctx && ctx.mid);
          r.appendChild(el("div", "c-head", model(rm).name + " replied:")); renderText(o, f.reply); r.appendChild(o); b.appendChild(r);
          // the reply is an answer like any other: rate it, mark lines, write a better one, or keep discussing
          if (ctx) answerControls(r, ctx.turn + 1, rm, f.reply, [], ctx.thread.concat([{ role: "user", content: f.discussed },
                                                                                       { role: "assistant", content: f.reply }]));
        }
        return;
      }
      if (f.wrong && f.wrong.length) {
        b.appendChild(el("div", "mut", "Lines you marked wrong:"));
        f.wrong.forEach(function (w) { b.appendChild(el("div", "c-bad", "\u2717 " + w)); });
        return;
      }
      if (f.better) { b.appendChild(el("div", "mut", "Your better answer:")); var w2 = el("div", "c-msg c-you c-sub"); renderText(w2, f.better); b.appendChild(w2); return; }
      var l = fbLabel(f); if (l) b.appendChild(el("div", null, "\u2022 " + l));
    });
    if (b.childNodes.length > 1) box.appendChild(b);
  }
  function remember(mid, turn, data) {
    var what = fbLabel(data);
    if (S && (what || data.better)) {
      S.fbx = S.fbx || {}; var kk = given(mid, turn, data.cmp_turn);
      var keep = {}; ["rating", "wrong", "better", "best", "prefer", "verdict", "cmp_turn"].forEach(function (x) { if (data[x] != null) keep[x] = data[x]; });
      keep.model = mid; keep.turn = turn; (S.fbx[kk] = S.fbx[kk] || []).push(keep);
    }
    if (!what || !S) return;
    S.given = S.given || {}; var k = given(mid, turn, data.cmp_turn);
    S.given[k] = (S.given[k] ? S.given[k] + "; " : "") + what; save();
  }
  function feedback(turn, data, btns, mid) {
    return fetch(API + "/api/feedback", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign(who(), { conv: S.id, turn: turn, model: mid || undefined }, data)) })
      .then(function (r) { if (r.ok && btns) btns.forEach(function (b) { b.disabled = true; }); if (r.ok) remember(mid, turn, data); return r.ok; });
  }

  // ---- per-answer feedback --------------------------------------------------------------------------------------
  // box: the answer; turn: its turn; mid: its model; thread: that model's messages (ending with this answer)
  function answerControls(box, turn, mid, text, flags, thread) {
    var about = { q: (thread[thread.length - 2] || {}).content || "", a: text };  // what a discussion of this answer is about
    if (flags.length) box.appendChild(el("div", "c-flag", "Not found in the sources: " + flags.join(", ") + ". Check these before you use them."));
    var row = el("div", "c-row"), btns = [], note = el("span", "mut");
    function btn(label, fn, keep) { var b = el("button", "c-btn", label); b.type = "button"; b.addEventListener("click", fn); row.appendChild(b); if (!keep) btns.push(b); return b; }
    function rate(r) { return function () { feedback(turn, { rating: r }, btns, mid).then(function (ok) { if (ok) note.textContent = "Thanks, noted."; }); }; }
    btn("Good", rate("good")); btn("Bad", rate("bad")); btn("\u201cI don't know\u201d would be better", rate("idk_better"));
    btn("Mark wrong lines\u2026", function () { markWrong(box, turn, mid, text, this); }, true);
    btn("Write a better answer\u2026", function () { writeBetter(box, turn, mid, this); }, true);
    btn("Discuss this answer\u2026", function () { discuss(box, turn, mid, thread, this, about); }, true);
    if (S.mode === "chat") {  // A/B against another answer
      var cmp = document.createElement("select"); cmp.className = "c-btn"; cmp.setAttribute("aria-label", "Compare with"); fillSelect(cmp, true);
      btn("Show another answer from:", function () { this.disabled = true; cmp.disabled = true; abAnswer(box, turn, mid, thread, cmp.value); }, true);
      row.appendChild(cmp);
    }
    row.appendChild(note); box.appendChild(row);
    if (S._reopen) {  // a reopened chat: the whole feedback chain on this answer
      var items = fbItems(mid, turn, null).concat(S.mode === "chat" ? fbItems(null, turn, null) : []);
      if (items.length) fbBlock(box, items, S._notes, { mid: mid, turn: turn, thread: thread });
      else {
        var prev = S.given && [S.given[given(mid, turn, null)], S.mode === "chat" ? S.given[given(null, turn, null)] : null].filter(Boolean).join("; ");
        if (prev) note.textContent = "Your feedback so far: " + prev + ".";
      }
    }
  }
  function markWrong(box, turn, mid, text, opener) {
    opener.disabled = true;
    var lines = text.split("\n").map(function (l) { return l.trim(); }).filter(function (l) { return l && !/^```/.test(l); });
    var p = el("div", "c-panel"); p.appendChild(el("div", "mut", "Tick the lines that are wrong or made up:"));
    lines.forEach(function (l) {
      var lab = el("label", "c-chk"), c = document.createElement("input"); c.type = "checkbox"; c.value = l;
      lab.appendChild(c); lab.appendChild(document.createTextNode(" " + l)); p.appendChild(lab);
    });
    var send = el("button", "c-btn", "Send"), note = el("span", "mut"); send.type = "button"; p.appendChild(send); p.appendChild(note);
    send.addEventListener("click", function () {
      var w = Array.prototype.map.call(p.querySelectorAll("input:checked"), function (c) { return c.value.slice(0, 600); });
      if (!w.length) { note.textContent = " Tick at least one line."; return; }
      feedback(turn, { wrong: w.slice(0, 60) }, [send], mid).then(function (ok) {
        if (ok) { note.textContent = " Thanks: " + w.length + " line" + (w.length > 1 ? "s" : "") + " marked wrong."; p.querySelectorAll("input").forEach(function (c) { c.disabled = true; }); }
      });
    });
    box.appendChild(p);
  }
  function writeBetter(box, turn, mid, opener, cmpTurn) {
    opener.disabled = true;
    var p = el("div", "c-panel"), ta = document.createElement("textarea"), send = el("button", "c-btn", "Submit my answer"), note = el("span", "mut");
    ta.rows = 4; ta.maxLength = 4000; ta.placeholder = "What should the answer have said? It will be used to train future models.";
    send.type = "button"; p.appendChild(ta); p.appendChild(send); p.appendChild(note); box.appendChild(p);
    send.addEventListener("click", function () {
      if (!ta.value.trim()) return;
      feedback(turn, cmpTurn != null ? { better: ta.value.trim(), cmp_turn: cmpTurn } : { better: ta.value.trim() }, [send], mid).then(function (ok) { if (ok) { ta.disabled = true; note.textContent = " Thanks, saved."; } });
    });
  }
  // a reply about this answer goes to this model only, checked against the man pages; it becomes part of its thread
  function discuss(box, turn, mid, thread, opener, about) {
    opener.disabled = true;
    var p = el("div", "c-panel"), ta = document.createElement("textarea"), send = el("button", "c-btn", "Send to this model + save as feedback");
    ta.rows = 2; ta.maxLength = 4000; ta.placeholder = "e.g. I suspect -z and --colour-mode are made up (saved as feedback on this answer; the model replies)";
    send.type = "button"; p.appendChild(ta); p.appendChild(send); box.appendChild(p);
    send.addEventListener("click", function () {
      var t = ta.value.trim(); if (!t || busy) return;
      if (thread[thread.length - 1].role !== "assistant") return;
      setBusy(true); send.disabled = true; ta.disabled = true;
      var hist = thread.concat([{ role: "user", content: t }]), reply = el("div", "c-msg c-bot c-sub");
      reply.appendChild(el("div", "c-head", model(mid).name + " replies:")); p.appendChild(reply);
      ask({ history: hist, model: mid, critique: true, about: about, typing: typing() }, reply, function (text, flags) {
        setBusy(false);
        if (text == null) { send.disabled = false; ta.disabled = false; return; }
        thread.push({ role: "user", content: t }, { role: "assistant", content: text });
        if (S.mode === "compare") { S.disc = S.disc || []; S.disc.push({ ti: S._ti != null ? S._ti : S.turns.length - 1, m: mid, q: t, a: text, flags: flags, turn: turn }); }
        else { S.meta = S.meta || {}; S.meta[S.msgs.length - 1] = { model: mid, flags: flags, disc: true }; }
        answerControls(reply, hist.length >> 1, mid, text, flags, thread);
        save();
      });
    });
  }
  function abAnswer(box, turn, mid, thread, other) {
    var hist = thread.slice(0, -1), alt = el("div", "c-msg c-bot c-alt");
    alt.appendChild(el("div", "c-head", "Another answer (B), from " + (other ? model(other).name : "the same model") + ":"));
    box.after(alt); setBusy(true);
    ask({ history: hist, model: other || mid, alt: true }, alt, function (t) {
      setBusy(false); if (t == null) return;
      var r2 = el("div", "c-row"), pick = [];
      [["Answer A is better", "a"], ["Answer B is better", "b"]].forEach(function (x) {
        var b = el("button", "c-btn", x[0]); b.type = "button"; pick.push(b);
        b.addEventListener("click", function () { feedback(turn, { prefer: x[1] }, pick); }); r2.appendChild(b);
      });
      alt.appendChild(r2); verdictRow(alt, turn, false);
    });
  }
  // when no answer is good
  function verdictRow(parent, turn, many, cmpTurn) {
    var row = el("div", "c-row"), btns = [], done = el("span", "mut");
    function b(label, data) {
      var x = el("button", "c-btn", label); x.type = "button"; btns.push(x); row.appendChild(x);
      if (cmpTurn != null) data.cmp_turn = cmpTurn;
      x.addEventListener("click", function () { feedback(turn, data, btns).then(function (ok) { if (ok) done.textContent = "Thanks, noted."; }); });
    }
    b(many ? "None of these are good" : "Neither is good", { verdict: "none_good" });
    b("\u201cI don't know\u201d would beat " + (many ? "all of these" : "both"), { verdict: "idk_better_all" });
    b("They're about the same", { verdict: "tie" });
    var w = el("button", "c-btn", "Write a better answer\u2026"); w.type = "button"; row.appendChild(w);
    w.addEventListener("click", function () { writeBetter(parent, turn, null, w, cmpTurn); });
    row.appendChild(done); parent.appendChild(row);
  }

  // ---- sessions ---------------------------------------------------------------------------------------------------
  function start(mode) {
    S = { id: uid(), mode: mode, msgs: [], threads: {}, models: [], turns: [], updated: Date.now() };
    if (mode === "compare") { S.models = picked(); S.models.forEach(function (m) { S.threads[m] = []; }); }
    $("#c-log").textContent = "";
    if (mode === "compare") $("#c-log").appendChild(el("div", "mut", "Comparing " + S.models.length + " models: " +
      S.models.map(function (m) { return model(m).name; }).join(", ") + ". Each keeps its own side of the conversation."));
    else $("#c-log").appendChild(el("div", "mut c-newnote", "New chat with " + model($("#c-pick").value).name +
      (past().length ? ". Your earlier chats stay under \u201cPast chats\u201d; this one joins them after its first answer." : ".")));
    $("#c-mode").textContent = mode === "compare" ? "Compare mode: on" : "Compare mode: off";
    $("#c-cmpbox").hidden = mode !== "compare" || S.models.length > 0;
    updExport();
  }
  function send() {
    if (busy) return;
    var t = $("#c-in").value.trim(); if (!t) return;
    if (LOCK) { status("Paused for now (see above).", true); return; }
    if (!$("#c-consent").checked) { status("Please read and accept the note above first.", true); return; }
    try { localStorage.setItem(KC, code()); localStorage.setItem(KOK, "1"); } catch (e) {}
    if (S.mode === "compare" && !S.models.length) {
      var ms = picked(); if (ms.length < 2) { status("Tick at least two models to compare.", true); return; }
      start("compare");  // picks up the ticked models and starts their threads
    }
    $("#c-in").value = "";
    stick = true;  // a new message: follow its answer
    $("#c-log").appendChild(el("div", "c-msg c-you", t));
    if (S.mode === "chat") chatTurn(t); else compareTurn(t);
  }
  function chatTurn(t) {
    var mid = $("#c-pick").value;
    S.msgs.push({ role: "user", content: t });
    var hist = S.msgs.slice(), turn = hist.length >> 1, box = el("div", "c-msg c-bot");
    box.appendChild(el("div", "c-head", model(mid).name)); $("#c-log").appendChild(box); setBusy(true);
    ask({ history: hist, model: mid, typing: typing() }, box, function (text, flags) {
      setBusy(false);
      if (text == null) { S.msgs.pop(); return; }
      S.msgs.push({ role: "assistant", content: text }); S.model = mid;
      S.meta = S.meta || {}; S.meta[S.msgs.length - 1] = { model: mid, flags: flags }; save();
      answerControls(box, turn, mid, text, flags, S.msgs);
    });
  }
  function compareTurn(t) {
    var turnNo = S.turns.length, grid = el("div", "c-cmp"), rec = { q: t, answers: {} }, ty = typing();
    $("#c-log").appendChild(grid); S.turns.push(rec); setBusy(true);
    var cols = S.models.map(function (m) { var c = el("div", "c-msg c-bot"); c.appendChild(el("div", "c-head", label(model(m)))); grid.appendChild(c); return c; });
    var replies = {};
    (function next(i) {
      if (i === S.models.length) { setBusy(false); save(); roundControls(grid, cols, turnNo, replies); return; }
      if (LOCK && !Object.keys(replies).length) { cols.slice(i).forEach(function (c) { c.appendChild(el("div", "mut c-meta", "Paused")); }); next(S.models.length); return; }
      var m = S.models[i], th = S.threads[m];
      th.push({ role: "user", content: t });
      ask({ history: th.slice(), model: m, cmpTurn: turnNo, typing: ty }, cols[i], function (text, flags) {
        if (text == null) th.pop();
        else { th.push({ role: "assistant", content: text }); replies[m] = text; rec.answers[m] = text;
               rec.flags = rec.flags || {}; rec.flags[m] = flags; save();  // saved per answer: a reload mid-round keeps it
               S._ti = turnNo; answerControls(cols[i], (th.length >> 1) - 1, m, text, flags, th); S._ti = null; }
        next(i + 1);
      });
    })(0);
  }

  function roundControls(grid, cols, turnNo, replies) {
    var picks = [];
    S.models.forEach(function (m, j) {
      if (replies[m] == null) return;
      var b = el("button", "c-btn", "This one is best"); b.type = "button"; picks.push(b);
      b.addEventListener("click", function () { feedback(turnNo, { best: m, cmp_turn: turnNo }, picks).then(function (ok) { if (ok) b.textContent = "Picked as best"; }); });
      cols[j].appendChild(b);
    });
    var v = el("div"); grid.after(v); verdictRow(v, turnNo, true, turnNo);
    if (S._reopen) {
      var items = fbItems(null, turnNo, turnNo);
      if (items.length) fbBlock(v, items);
      else { var prev = S.given && S.given[given(null, turnNo, turnNo)]; if (prev) v.appendChild(el("div", "mut", "Your feedback on this round so far: " + prev + ".")); }
    }
  }

  // ---- export (user 2026-12-31): the whole conversation as one Markdown file; in compare mode every model's answer
  function updExport() {
    var b = $("#c-export"); if (!b || !S) return;
    var has = S.mode === "compare" ? S.turns.length > 0 : S.msgs.some(function (m) { return m.role === "assistant"; });
    b.hidden = !has; b.textContent = S.mode === "compare" ? "Export all" : "Export chat";
  }
  function exportMd() {
    var L = [], when = new Date(S.updated || Date.now());
    function block(t) { return String(t == null ? "" : t).replace(/\r/g, ""); }
    if (S.mode === "compare") {
      L.push("# Delphyn comparison", "", "Exported " + when.toLocaleString() + ". Models: " +
        S.models.map(function (m) { return model(m).name; }).join(", ") + ".", "");
      S.turns.forEach(function (r, i) {
        L.push("## Question " + (i + 1), "", "> " + block(r.q).split("\n").join("\n> "), "");
        S.models.forEach(function (m) {
          L.push("### " + model(m).name, "", r.answers && r.answers[m] != null ? block(r.answers[m]) : "_(no answer)_", "");
        });
        (S.disc || []).filter(function (d) { return d.ti === i; }).forEach(function (d) {
          L.push("#### Follow-up with " + model(d.m).name, "", "> " + block(d.q).split("\n").join("\n> "), "", block(d.a), "");
        });
      });
    } else {
      L.push("# Delphyn chat with " + model(S.model || $("#c-pick").value).name, "", "Exported " + when.toLocaleString() + ".", "");
      S.msgs.forEach(function (m) {
        if (m.role === "user") L.push("**You:**", "", "> " + block(m.content).split("\n").join("\n> "), "");
        else L.push("**Delphyn:**", "", block(m.content), "");
      });
    }
    var blob = new Blob([L.join("\n")], { type: "text/markdown" }), a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "delphyn-" + (S.mode === "compare" ? "comparison" : "chat") + "-" + when.toISOString().slice(0, 16).replace(/[:T]/g, "-") + ".md";
    document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  // ---- past chats (this browser only) --------------------------------------------------------------------------------
  function past() { try { return JSON.parse(localStorage.getItem(KH) || "[]"); } catch (e) { return []; } }
  function putPast(list) { try { localStorage.setItem(KH, JSON.stringify(list.slice(0, MAXH))); } catch (e) {} }
  function save() {
    var first = S.mode === "chat" ? (S.msgs[0] || {}).content : (S.turns[0] || {}).q; if (!first) return;
    S.updated = Date.now(); S.title = (S.mode === "compare" ? "[compare] " : "") + first.slice(0, 60);
    putPast([JSON.parse(JSON.stringify(S))].concat(past().filter(function (c) { return c.id !== S.id; }))); listPast(); updExport();
  }
  function listPast() {
    var sel = $("#c-past"); sel.textContent = "";
    sel.appendChild(new Option("Past chats in this browser (" + past().length + ")", ""));
    past().forEach(function (c) { sel.appendChild(new Option(new Date(c.updated).toLocaleDateString() + " \u00b7 " + c.title, c.id)); });
  }
  function openPast(id) {
    var c = past().filter(function (x) { return x.id === id; })[0]; if (!c || busy) return;
    $("#c-log").textContent = ""; $("#c-log").appendChild(el("div", "mut", "Opening\u2026"));
    // the feedback given on this chat, as the chat computer has it (also what was given before the browser kept a copy)
    fetch(API + "/api/myfeedback", { method: "POST", headers: { "Content-Type": "application/json" },
                                     body: JSON.stringify(Object.assign(who(), { conv: c.id })) })
      .then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
      .then(function (j) {
        if (j && j.feedback) {
          var fx = {};
          j.feedback.forEach(function (f) {
            var k = f.model ? given(f.model, f.turn || 0, null) : given(null, f.turn || 0, f.cmp_turn);
            (fx[k] = fx[k] || []).push(f);
          });
          c.fbx = fx;  // the chat computer's copy is complete; this browser's own copy is only newer feedback
        }
        drawPast(c);
      });
  }
  function drawPast(c) {
    S = c; $("#c-log").textContent = ""; $("#c-cmpbox").hidden = true; S._reopen = true;
    // discussions already in the conversation itself (chat mode keeps them in the messages; compare mode in S.disc)
    S._notes = (S.msgs || []).filter(function (m) { return m.role === "user"; }).map(function (m) { return m.content; })
      .concat((S.disc || []).map(function (d) { return d.q; }));
    $("#c-mode").textContent = S.mode === "compare" ? "Compare mode: on" : "Compare mode: off";
    updExport();
    // every answer gets its feedback buttons again (and shows what was already given); follow-ups continue the chat
    if (S.mode === "chat") {
      if (S.model && model(S.model).kind) $("#c-pick").value = S.model;
      var meta = S.meta || {};
      if (S.msgs.length && S.msgs[S.msgs.length - 1].role === "user") S.msgs.pop();  // a question left without an answer
      S.msgs.forEach(function (m, i) {
        if (m.role === "user") { $("#c-log").appendChild(el("div", "c-msg c-you" + ((meta[i + 1] || {}).disc ? " c-sub" : ""), m.content)); return; }
        var md = meta[i] || {}, mid = md.model || S.model || $("#c-pick").value;
        var b = el("div", "c-msg c-bot" + (md.disc ? " c-sub" : "")), o = el("div");
        b.appendChild(el("div", "c-head", model(mid).name + (md.disc ? " replies:" : ""))); renderText(o, m.content); b.appendChild(o);
        $("#c-log").appendChild(b);
        answerControls(b, i >> 1, mid, m.content, md.flags || [], S.msgs.slice(0, i + 1));
      });
    } else {
      S.threads = S.threads || {};
      S.turns.forEach(function (t, ti) {
        $("#c-log").appendChild(el("div", "c-msg c-you", t.q));
        var g = el("div", "c-cmp"), cols = [], replies = {}; $("#c-log").appendChild(g);
        S.models.forEach(function (m) {
          var b = el("div", "c-msg c-bot"), o = el("div"), a = t.answers[m]; b.appendChild(el("div", "c-head", label(model(m))));
          renderText(o, a || "(no answer)"); b.appendChild(o); g.appendChild(b); cols.push(b);
          var th = S.threads[m] || [], idx = -1;
          for (var k = 0; k < th.length; k++) if (th[k].role === "assistant" && th[k].content === a) { idx = k; break; }
          if (a != null && idx >= 0) {
            replies[m] = a; S._ti = ti;
            answerControls(b, idx >> 1, m, a, (t.flags || {})[m] || [], th.slice(0, idx + 1)); S._ti = null;
          }
          (S.disc || []).forEach(function (d) {
            if (d.ti !== ti || d.m !== m) return;
            b.appendChild(el("div", "c-msg c-you c-sub", d.q));
            var r = el("div", "c-msg c-bot c-sub"), ro = el("div"); r.appendChild(el("div", "c-head", model(m).name + " replies:"));
            renderText(ro, d.a); r.appendChild(ro); b.appendChild(r);
            var j = -1; for (var k2 = 0; k2 < th.length; k2++) if (th[k2].role === "assistant" && th[k2].content === d.a) { j = k2; break; }
            if (j >= 0) answerControls(r, j >> 1, m, d.a, d.flags || [], th.slice(0, j + 1));
          });
        });
        if (Object.keys(replies).length) roundControls(g, cols, ti, replies);  // a round cut off by a reload: nothing to judge
      });
      // drop a model's unanswered last question (a reload mid-round), so its next follow-up is well formed
      S.models.forEach(function (m) { var th = S.threads[m] || []; if (th.length && th[th.length - 1].role === "user") th.pop(); });
      if (!S.models.length) $("#c-cmpbox").hidden = false;
    }
    S._reopen = false;
    $("#c-log").appendChild(el("div", "mut", "Reopened from this browser: you can rate any answer above or keep going below."));
    stick = true; LOG.scrollTop = LOG.scrollHeight;
  }

  // ---- layout: the conversation and the input fill the browser window, live as it is resized (user 2026-12-31) ------
  var LOG = $("#c-log"), stick = true;
  function fit() {
    if (window.innerWidth <= 700) { LOG.style.height = ""; return; }  // phones: the page scrolls as a whole
    var below = 0, n = LOG.nextElementSibling;
    for (; n; n = n.nextElementSibling) if (!n.hidden && n.tagName !== "SCRIPT") below += n.getBoundingClientRect().height + 8;
    // the whole chat (box, input, buttons) fits on the screen below the text above it; a short window scrolls
    var top = LOG.getBoundingClientRect().top + window.scrollY;
    LOG.style.height = Math.max(260, window.innerHeight - Math.min(top, window.innerHeight * 0.45) - below - 20) + "px";
  }
  window.addEventListener("resize", fit);
  if (window.ResizeObserver) { var ro = new ResizeObserver(fit); ["#c-in", "#c-cmpbox", "#c-status"].forEach(function (q) { if ($(q)) ro.observe($(q)); }); }
  // follow a streaming answer while the reader is at the bottom; stop following when they scroll up
  LOG.addEventListener("scroll", function () { stick = LOG.scrollHeight - LOG.scrollTop - LOG.clientHeight < 80; });
  new MutationObserver(function () { if (stick) LOG.scrollTop = LOG.scrollHeight; }).observe(LOG, { childList: true, subtree: true, characterData: true });
  window.addEventListener("hashchange", function () { setTimeout(fit, 0); });
  setTimeout(fit, 0);

  // ---- wiring -----------------------------------------------------------------------------------------------------
  try { $("#c-code").value = localStorage.getItem(KC) || ""; $("#c-consent").checked = localStorage.getItem(KOK) === "1"; } catch (e) {}
  $("#c-send").addEventListener("click", send);
  if ($("#c-export")) $("#c-export").addEventListener("click", function () { if (S) exportMd(); });
  $("#c-in").addEventListener("keydown", function (e) { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); send(); } });
  // New chat always works, even with past chats or an answer under way (that answer is stopped)
  $("#c-new").addEventListener("click", function () {
    cancelLive(); GEN++; ACTIVE.splice(0).forEach(function (c) { try { c.abort(); } catch (e) {} }); setBusy(false);
    var mode = S && S.mode === "compare" ? "compare" : "chat";
    start(mode); if (mode === "compare") { S.models = []; $("#c-cmpbox").hidden = false; }
    $("#c-past").value = ""; status(""); $("#c-in").focus();
  });
  $("#c-mode").addEventListener("click", function () {
    if (busy) return;
    if (S.mode === "compare") { start("chat"); return; }
    start("compare"); S.models = []; $("#c-cmpbox").hidden = false;
    $("#c-log").appendChild(el("div", "mut", "Pick the models to compare below, then ask your question."));
  });
  $("#c-cmpdefault").addEventListener("click", function () { fillPicker(lineup($("#c-pick").value)); });
  $("#c-cmpall").addEventListener("click", function () { fillPicker(MODELS.map(function (m) { return m.id; })); });
  $("#c-past").addEventListener("change", function () { if (this.value) openPast(this.value); });
  $("#c-del").addEventListener("click", function () { if (busy) return; putPast(past().filter(function (c) { return c.id !== S.id; })); start("chat"); listPast(); });
  $("#c-delall").addEventListener("click", function () {
    if (busy || !confirm("Delete all past chats saved in this browser?")) return;
    try { localStorage.removeItem(KH); } catch (e) {} start("chat"); listPast();
  });
  $("#c-pick").addEventListener("change", function () {
    $("#c-model").textContent = model(this.value).name;
    try { localStorage.setItem(KM, this.value); } catch (e) {}
    var nn = $("#c-log .c-newnote"); if (nn && S.mode === "chat" && !S.msgs.length) nn.textContent = nn.textContent.replace(/^New chat with [^.]*/, "New chat with " + model(this.value).name);
    if (S.mode === "compare" && !S.models.length) fillPicker(lineup(this.value));
  });
  $("#c-newmodels button").addEventListener("click", function () { $("#c-newmodels").hidden = true; });
  start("chat"); listPast(); health(); loadModels();
  setInterval(function () { if (!document.hidden) loadModels(); }, 120000);
  setInterval(function () { if (!document.hidden && !busy && !LOCK && location.hash === "#chat") health(); }, 15000);
})();
