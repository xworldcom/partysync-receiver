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
 * Scrolling is our own drag handling; a tap on a row sends queuePick to the Mac (it presses Next n times).
 * Every tap is reported once per wake so delivery stays visible in the Mac log. */
(function () {
  var VERSION = "pp13-2026-11-29a";
  var PEEK_MS = 15000;
  var MAX_ROWS = 10;           // the Mac presses Next at most 10 times (QueuePick.maxSkips)
  var TAP_SLOP = 12;           // px of finger travel that still counts as a tap
  var PICK_LOCK_MS = 4000;
  var send = null;
  var items = [];
  var current = "";
  var lastSig = "";
  var peekTimer = 0;
  var pickedAt = 0;
  var panel, head, list, note;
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
      "#ps-upnext{position:fixed;top:4vmin;right:4vmin;bottom:4vmin;width:36vw;z-index:2147483004;display:none;flex-direction:column;" +
        "background:rgba(12,12,16,.82);border-radius:2.4vmin;color:#fff;font-family:'Google Sans',Roboto,Helvetica,Arial,sans-serif;" +
        "box-shadow:0 1vmin 5vmin rgba(0,0,0,.5);overflow:hidden;pointer-events:auto;touch-action:none;user-select:none;-webkit-user-select:none}",
      "#ps-upnext.on{display:flex}",
      "body.ps-qr-on #ps-upnext{bottom:calc(4vmin + 34vmin)}",
      "#ps-upnext .h{flex:none;padding:2.2vmin 3vmin 1.2vmin;font-size:3.4vmin;font-weight:700;letter-spacing:.02em}",
      "#ps-upnext .h small{display:block;font-size:2.4vmin;font-weight:400;opacity:.65;margin-top:.4vmin;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      "#ps-upnext .l{flex:1;overflow:hidden;position:relative}",
      "#ps-upnext .rows{position:absolute;left:0;right:0;top:0;will-change:transform}",
      "#ps-upnext .r{display:flex;align-items:center;gap:2vmin;padding:1.3vmin 3vmin;min-height:9vmin;box-sizing:border-box}",
      "#ps-upnext .r.hit{background:rgba(255,255,255,.18)}",
      "#ps-upnext .r.picked{background:rgba(0,194,255,.35)}",
      "#ps-upnext .i{flex:none;width:7.5vmin;height:7.5vmin;border-radius:1vmin;background:#333 center/cover}",
      "#ps-upnext .tx{min-width:0;flex:1}",
      "#ps-upnext .t{font-size:2.9vmin;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      "#ps-upnext .a{font-size:2.4vmin;opacity:.7;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}",
      "#ps-upnext .n{flex:none;padding:1vmin 3vmin 1.6vmin;font-size:2.3vmin;opacity:.75;min-height:2.6vmin}",
      /* Now playing with a queue: art + title move left so the list sits beside the album art. */
      "body.ps-upnext-dock #ps-np{padding-right:calc(36vw + 8vmin);gap:4vw}",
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
    note = el("div", "n", panel);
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
    var qr = document.getElementById("ps-qr");
    document.body.classList.toggle("ps-qr-on", !!(qr && qr.classList.contains("on")));
  }

  function draw() {
    head.innerHTML = "";
    head.appendChild(document.createTextNode("Up next"));
    if (current) { var sm = document.createElement("small"); sm.textContent = "Now: " + current; head.appendChild(sm); }
    list.innerHTML = "";
    items.forEach(function (it, i) {
      var r = el("div", "r", list);
      r.setAttribute("data-i", String(i));
      var im = el("div", "i", r);
      if (it.art && String(it.art).indexOf("https://") === 0) im.style.backgroundImage = "url(\"" + String(it.art).replace(/"/g, "") + "\")";
      var tx = el("div", "tx", r);
      el("div", "t", tx).textContent = String(it.title || "");
      el("div", "a", tx).textContent = String(it.artist || "");
    });
    note.textContent = "Tap a song to play it next";
    setScroll(0);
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
    if (!d.moved && d.row) pick(Number(d.row.getAttribute("data-i")), d.row);
    holdPeek();
  }
  function cancel() { if (drag && drag.row) drag.row.classList.remove("hit"); drag = null; }

  function pick(i, row) {
    var it = items[i];
    if (!it || !it.entity) return;
    var now = Date.now();
    if (now - pickedAt < PICK_LOCK_MS) return;
    pickedAt = now;
    row.classList.add("picked");
    note.textContent = "Skipping to \u201c" + String(it.title || "") + "\u201d\u2026";
    report({ type: "queuePick", version: VERSION, entity: String(it.entity), index: i, title: String(it.title || "") });
    // A new queue from the Mac redraws the list; if none comes (Spotify refused), clear the mark.
    var sigAtPick = lastSig;
    setTimeout(function () {
      if (lastSig !== sigAtPick) return;
      row.classList.remove("picked");
      note.textContent = "Tap a song to play it next";
    }, 8000);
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
    var sig = next.map(function (i) { return i.entity; }).join("|") + "#" + cur;
    if (sig !== lastSig) {
      lastSig = sig; items = next; current = cur;
      pickedAt = 0;
      draw();
    }
    render();
    return { touch: true, queue: items.length, panel: panel.classList.contains("on") ? (docked() ? "docked" : "peek") : "hidden", own: true };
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
