/* PartySync receiver touch (pp13). Touch screens only (Nest Hub); TVs never run any of this.
 *
 * Why pp13 replaced pp12 (Basement Hub, Nov 29 1:49–1:55 PM ET):
 * - pp12 showed the Cast framework's own <touch-controls> for 15 s after a tap. Its buttons talk to the
 *   media session: the next tap paused the party stream (MEDIA_STATUS paused 13:49:41, no PAUSE from the Mac),
 *   then a +15 s seek, then a tap on its "Up next" BrowseContent carousel became a real LOAD. The framework
 *   ended our WAV session (idle/interrupted 13:50:13.433) BEFORE our LOAD interceptor ran (queuePick reached
 *   the Mac 383 ms later), and dropping that LOAD left the player answering nothing until the Mac re-LOADed.
 * - While mirroring, mirror.js hid <touch-controls> with no wake exception, so the carousel never showed.
 * So pp13 never shows the framework's touch layer and never hands it media items. "Up next" is our own
 * panel: beside the album art on Now playing, and slid in over any other style or the mirror on a tap.
 * Raw touches do reach the page on the Hub (pointerdown/touchstart/mousedown at 13:42:01 on Basement).
 * Scrolling is our own drag handling; a tap on a row sends queuePick to the Mac, which adds the song to Spotify's
 * queue so it plays NEXT (pp13b, Kevin 2:21 PM: no instant skip — with the house delay a skip looked like nothing
 * happened). The tapped song jumps to the top with a "Playing next" badge at once; the Mac confirms it with
 * `queue.playNext` (else the mark is dropped after CONFIRM_MS). Panel sits LEFT of the album art; no hint text.
 * Every tap is reported once per wake so delivery stays visible in the Mac log. */
(function () {
  var VERSION = "pp15-2026-11-29c";
  var PEEK_MS = 15000;
  var MAX_ROWS = 20;           // what the Mac sends (SpotifyQueue.maxItems)
  var CONFIRM_MS = 10000;      // optimistic "Playing next" mark without the Mac's confirmation
  var TAP_SLOP = 12;           // px of finger travel that still counts as a tap
  var PICK_LOCK_MS = 1000;
  var PREFIX = "partysync:queue:";
  var send = null;
  var items = [];
  var current = "";
  var picked = [];             // queue.picked from the Mac: screen picks Spotify still has waiting, in play order
  var macPending = [];         // queue.pending from the Mac (pp13e): sent to Spotify, not in its snapshot yet
  var pendings = [];           // [{ uri, item, at }] — tapped here, in tap order, waiting for the Mac to confirm
  var lastSig = "";
  var lastRowsSig = "";        // pp13f: what we last reported drawing (diagnostics to the Mac log)
  var peekTimer = 0;
  var pickedAt = 0;
  var panel, head, list;
  var drag = null;

  function ctx() { return cast.framework.CastReceiverContext.getInstance(); }
  function touchSupported() {
    try { var c = ctx().getDeviceCapabilities(); return !!(c && c.touch_input_supported); } catch (e) { return false; }
  }
  function setSender(fn) { send = fn; }
  function report(body) { if (send) { try { send(body); } catch (e) {} } }

  function css() {
    var s = document.createElement("style");
    s.textContent = [
      /* The framework's touch layer is never shown on touch screens: its play/pause/seek/carousel act on the
       * party stream. The default player stays visible (style "none") but takes no touches. */
      "body.ps-touch touch-controls{display:none !important}",
      "body.ps-touch cast-media-player{pointer-events:none !important}",
      "#ps-upnext{position:fixed;top:4vmin;left:4vmin;bottom:4vmin;width:36vw;z-index:2147483004;display:none;flex-direction:column;" +
        "background:rgba(12,12,16,.82);border-radius:2.4vmin;color:#fff;font-family:'Google Sans',Roboto,Helvetica,Arial,sans-serif;" +
        "box-shadow:0 1vmin 5vmin rgba(0,0,0,.5);overflow:hidden;pointer-events:auto;touch-action:none;user-select:none;-webkit-user-select:none}",
      "#ps-upnext.on{display:flex}",
      "#ps-upnext .h{flex:none;padding:2.2vmin 3vmin 1.2vmin;font-size:3.4vmin;font-weight:700;letter-spacing:.02em}",
      "#ps-upnext .h small{display:block;font-size:2.4vmin;font-weight:400;opacity:.65;margin-top:.4vmin;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      "#ps-upnext .l{flex:1;overflow:hidden;position:relative}",
      "#ps-upnext .rows{position:absolute;left:0;right:0;top:0;will-change:transform}",
      "#ps-upnext .r{display:flex;align-items:center;gap:2vmin;padding:1.3vmin 3vmin;min-height:9vmin;box-sizing:border-box}",
      "#ps-upnext .r.hit{background:rgba(255,255,255,.18)}",
      "#ps-upnext .r.next{background:rgba(0,194,255,.28)}",
      "#ps-upnext .r.queued{background:rgba(0,194,255,.12)}",
      "#ps-upnext .b.q{background:rgba(0,194,255,.55)}",
      "#ps-upnext .b{display:inline-block;margin-bottom:.5vmin;padding:.2vmin 1.2vmin;border-radius:1vmin;background:#00c2ff;color:#001a24;font-size:2vmin;font-weight:700;letter-spacing:.03em;text-transform:uppercase}",
      "#ps-upnext .i{flex:none;width:7.5vmin;height:7.5vmin;border-radius:1vmin;background:#333 center/cover}",
      "#ps-upnext .tx{min-width:0;flex:1}",
      "#ps-upnext .t{font-size:2.9vmin;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      "#ps-upnext .a{font-size:2.4vmin;opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      /* Now playing with a queue: art + title move right so the list sits LEFT of the album art. */
      "body.ps-upnext-dock #ps-np{padding-left:calc(36vw + 8vmin);padding-right:4vw;gap:4vw}",
      "body.ps-upnext-dock #ps-np .txt{max-width:28vw}"
    ].join("\n");
    document.head.appendChild(s);
  }

  function el(tag, cls, parent) { var e = document.createElement(tag); if (cls) e.className = cls; parent.appendChild(e); return e; }

  function build() {
    css();
    panel = el("div", "", document.body); panel.id = "ps-upnext";
    head = el("div", "h", panel);
    var l = el("div", "l", panel);
    list = el("div", "rows", l);
    panel.addEventListener("pointerdown", down, { passive: true });
    panel.addEventListener("touchstart", down, { passive: true });
    window.addEventListener("pointermove", move, { passive: true });
    window.addEventListener("touchmove", move, { passive: true });
    window.addEventListener("pointerup", up, { passive: true });
    window.addEventListener("touchend", up, { passive: true });
    window.addEventListener("pointercancel", cancel, { passive: true });
    window.addEventListener("touchcancel", cancel, { passive: true });
  }

  // ---- what to show
  function styleNow() {
    var s = window.PartySyncScreens && window.PartySyncScreens.state ? window.PartySyncScreens.state() : null;
    return s || { style: "none", covered: false };
  }
  function docked() {
    var s = styleNow();
    return items.length > 0 && s.style === "nowPlaying" && !s.covered;
  }
  function peeking() { return peekTimer !== 0; }

  function render() {
    if (!panel) return;
    var touch = touchSupported();
    document.body.classList.toggle("ps-touch", touch);
    var dock = touch && docked();
    var show = touch && items.length > 0 && (dock || peeking());
    document.body.classList.toggle("ps-upnext-dock", dock);
    panel.classList.toggle("on", show);
  }

  function uriOf(entity) {
    var e = String(entity || "");
    if (e.indexOf(PREFIX) !== 0) return "";
    var rest = e.slice(PREFIX.length), c = rest.indexOf(":");
    return c < 0 ? "" : rest.slice(c + 1);
  }

  /* pp13d: a song is "queued" if the Mac reports Spotify has it waiting, or it was just tapped here. */
  function isQueued(uri) { return !!uri && (picked.indexOf(uri) >= 0 || macPending.indexOf(uri) >= 0 || !!pendingFor(uri)); }
  function pendingFor(uri) { for (var k = 0; k < pendings.length; k++) if (pendings[k].uri === uri) return pendings[k]; return null; }

  /* Rows in Spotify's real order (it lists hand-queued songs first, in tap order). Each queued song
   * appears once; a fresh tap Spotify hasn't listed yet sits right after the other picks. The top row is
   * "Playing next" only when it is one of ours; the other picks say "Queued" (pp13d, Kevin 3:14 PM: the
   * list must move up as songs play, and the mark must be on the song that really plays next). */
  function rows() {
    var seen = {}, out = [], lastPick = -1;
    /* pp13e (Kevin 3:51 PM: a tapped song flicked back to its old spot for a moment): a pick Spotify's
     * snapshot doesn't show yet — tapped here or reported pending by the Mac — stays after the confirmed
     * picks and its old spot is hidden, until the Mac confirms it. A lagging snapshot never moves it back. */
    var waiting = [], wait = {};
    function addWait(uri, item) {
      if (!uri || wait[uri] || picked.indexOf(uri) >= 0) return;
      if (!item) { for (var k = 0; k < items.length; k++) if (uriOf(items[k].entity) === uri) { item = items[k]; break; } }
      if (!item && pendingFor(uri)) item = pendingFor(uri).item;
      if (!item) return;
      wait[uri] = true; waiting.push({ uri: uri, item: item });
    }
    macPending.forEach(function (u) { addWait(u, null); });          // Mac's order = tap order
    pendings.forEach(function (w) { addWait(w.uri, w.item); });       // taps the Mac hasn't echoed yet (newest)
    items.forEach(function (it) {
      var u = uriOf(it.entity);
      if (wait[u]) return;
      if (isQueued(u)) { if (seen[u]) return; seen[u] = true; out.push({ it: it, q: true }); lastPick = out.length - 1; }
      else out.push({ it: it, q: false });
    });
    out.splice.apply(out, [lastPick + 1, 0].concat(waiting.map(function (w) { return { it: w.item, q: true }; })));
    return out.map(function (r, i) { return { it: r.it, next: r.q && i === 0, queued: r.q && i > 0 }; });
  }

  function draw(keepScroll, why) {
    head.innerHTML = "";
    head.appendChild(document.createTextNode("Up next"));
    if (current) { var sm = document.createElement("small"); sm.textContent = "Now: " + current; head.appendChild(sm); }
    list.innerHTML = "";
    var rs = rows();
    /* pp13f diag (Kevin 5:05 PM: "the song I click still jumps around"): report every change of the drawn
     * order to the Mac log, so a jump can be traced to the message that caused it. */
    var rsig = rs.slice(0, 6).map(function (r) { return (r.next ? "N:" : r.queued ? "Q:" : "-:") + String(r.it.title || "").slice(0, 24); }).join(" | ");
    if (rsig !== lastRowsSig) { lastRowsSig = rsig; report({ type: "upnextRows", version: VERSION, why: why || "?", rows: rsig }); }
    rs.forEach(function (r) {
      var it = r.it;
      var row = el("div", r.next ? "r next" : r.queued ? "r queued" : "r", list);
      row.setAttribute("data-uri", uriOf(it.entity));
      row.setAttribute("data-entity", String(it.entity || ""));
      var im = el("div", "i", row);
      if (it.art && String(it.art).indexOf("https://") === 0) im.style.backgroundImage = "url(\"" + String(it.art).replace(/"/g, "") + "\")";
      var tx = el("div", "tx", row);
      if (r.next) el("div", "b", tx).textContent = "Playing next";
      else if (r.queued) el("div", "b q", tx).textContent = "Queued";
      el("div", "t", tx).textContent = String(it.title || "");
      el("div", "a", tx).textContent = String(it.artist || "");
    });
    setScroll(keepScroll ? scrollY : 0);
  }

  // ---- our own drag-to-scroll + tap (no reliance on native scrolling on the Hub)
  var scrollY = 0;
  function maxScroll() { var l = list.parentNode; return Math.max(0, list.scrollHeight - l.clientHeight); }
  function setScroll(y) { scrollY = Math.max(0, Math.min(maxScroll(), y)); list.style.transform = "translateY(" + (-scrollY) + "px)"; }
  function pt(ev) { var t = ev.touches && ev.touches[0] || ev.changedTouches && ev.changedTouches[0]; return t ? { x: t.clientX, y: t.clientY } : { x: ev.clientX, y: ev.clientY }; }

  function down(ev) {
    if (drag && ev.type === "pointerdown" && drag.kind === "touch") return; // same finger, second event family
    var p = pt(ev);
    var row = ev.target && ev.target.closest ? ev.target.closest(".r") : null;
    drag = { kind: ev.type === "touchstart" ? "touch" : "pointer", y0: p.y, x0: p.x, s0: scrollY, moved: false, row: row };
    if (row) row.classList.add("hit");
    holdPeek();
  }
  function move(ev) {
    if (!drag) return;
    if (ev.type === "pointermove" && drag.kind === "touch") return;
    var p = pt(ev);
    if (Math.abs(p.y - drag.y0) > TAP_SLOP || Math.abs(p.x - drag.x0) > TAP_SLOP) {
      drag.moved = true;
      if (drag.row) { drag.row.classList.remove("hit"); drag.row = null; }
    }
    if (drag.moved) setScroll(drag.s0 - (p.y - drag.y0));
  }
  function up(ev) {
    if (!drag) return;
    if (ev.type === "pointerup" && drag.kind === "touch") return;
    var d = drag; drag = null;
    if (d.row) d.row.classList.remove("hit");
    if (!d.moved && d.row) pick(d.row);
    holdPeek();
  }
  function cancel() { if (drag && drag.row) drag.row.classList.remove("hit"); drag = null; }

  function itemFor(entity) {
    for (var k = 0; k < items.length; k++) if (items[k].entity === entity) return items[k];
    return null;
  }

  function pick(row) {
    var entity = row.getAttribute("data-entity"), uri = row.getAttribute("data-uri");
    var it = itemFor(entity) || (pendingFor(uri) ? pendingFor(uri).item : null);
    if (!it || !uri) return;
    if (isQueued(uri)) return;                           // already queued: a second tap does nothing
    var now = Date.now();
    if (now - pickedAt < PICK_LOCK_MS) return;           // finger bounce / double tap on another row
    pickedAt = now;
    var w = { uri: uri, item: it, at: now };
    pendings.push(w);
    setTimeout(function () {                             // the Mac never confirmed (Spotify refused, offline…)
      var k = pendings.indexOf(w);
      if (k >= 0) { pendings.splice(k, 1); draw(true, "expire"); }
    }, CONFIRM_MS);
    draw(false, "tap");                                  // instant: song moves up (after earlier picks) with its badge
    report({ type: "queuePick", version: VERSION, entity: String(it.entity), title: String(it.title || "") });
  }

  // ---- tap anywhere: show the panel for a while (never touches playback)
  function holdPeek() {
    clearTimeout(peekTimer);
    peekTimer = setTimeout(function () { peekTimer = 0; render(); }, PEEK_MS);
    render();
  }
  var lastReportAt = 0;
  function onTouch(ev) {
    if (!touchSupported()) return;
    var inPanel = panel && panel.contains(ev.target);
    var wasShown = panel && panel.classList.contains("on");
    if (!inPanel) holdPeek();
    var now = Date.now();
    if (now - lastReportAt > 2000 && (ev.type === "pointerdown" || ev.type === "touchstart")) {
      lastReportAt = now;
      var p = pt(ev);
      report({ type: "touch", version: VERSION, kind: ev.type, x: Math.round(p.x || 0), y: Math.round(p.y || 0),
               target: inPanel ? "upnext" : (ev.target && ev.target.tagName ? ev.target.tagName.toLowerCase() : "?"),
               panel: wasShown ? "shown" : "hidden", queue: items.length });
    }
  }
  ["pointerdown", "touchstart"].forEach(function (k) {
    document.addEventListener(k, onTouch, { capture: true, passive: true });
  });

  /* Called with every `screen` message. Missing/empty queue hides the panel. */
  function update(q) {
    if (!touchSupported()) return { touch: false };
    var next = q && q.items && q.items.length ? q.items.slice(0, MAX_ROWS) : [];
    var cur = q && typeof q.current === "string" ? q.current : "";
    /* pp13f root cause (Kevin 5:05 PM): with a pending pick and no confirmed one, the Mac sends picked=[]
     * and playNext=<the pending pick>; the old-Mac fallback below turned that into a CONFIRMED pick, so the
     * row was drawn at its stale old spot. The fallback now applies only to Macs that send no `picked`. */
    var pk = q && Array.isArray(q.picked) ? q.picked.map(String)
           : (q && typeof q.playNext === "string" && q.playNext ? [q.playNext] : []);   // older Mac builds (no `picked`)
    var pend = q && q.pending && q.pending.length ? q.pending.map(String) : [];
    var sig = next.map(function (i) { return i.entity; }).join("|") + "#" + cur + "#" + pk.join("|") + "#" + pend.join("|");
    if (sig !== lastSig) {
      lastSig = sig; items = next; current = cur; picked = pk; macPending = pend;
      pendings = pendings.filter(function (w) { return picked.indexOf(w.uri) < 0; });
      draw(true, "mac");
    }
    render();
    return { touch: true, queue: items.length, playNext: (picked.length > 0 || pendings.length > 0 || macPending.length > 0), picked: picked.length, pending: macPending.length,
             panel: panel.classList.contains("on") ? (docked() ? "docked" : "peek") : "hidden", own: true };
  }

  /* The framework's carousel is never used: clear any left behind. */
  function clearFrameworkCarousel() {
    try { cast.framework.ui.Controls.getInstance().setBrowseContent(null); } catch (e) {}
  }

  build();
  if (touchSupported()) clearFrameworkCarousel();
  setInterval(render, 1000);
  window.PartySyncTouch = { update: update, setSender: setSender, render: render, version: VERSION };
})();
