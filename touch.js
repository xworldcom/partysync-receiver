/* PartySync receiver touch (PP-20, pp12). Touch screens only (Nest Hub); TVs never run any of this.
 * - The Mac's `screen` message may carry `queue` (Spotify "Up next"). We hand it to the Cast framework
 *   as BrowseContent, so the Hub's own touch controls show a scrollable carousel.
 * - A tap on a carousel item arrives as a LOAD whose media.entity is "partysync:queue:<i>:<uri>".
 *   receiver.js's LOAD interceptor passes it here; we tell the Mac and drop the LOAD, so the
 *   music playing now is never replaced.
 * - Balance with PP-16 (visuals hide the framework's touch layer): a raw tap anywhere wakes the
 *   controls (body.ps-awake) for IDLE_MS; with no touches the visuals come back.
 * - The first raw touches are reported to the Mac ("touch" message) so delivery can be checked
 *   from the Mac log. */
(function () {
  var VERSION = "pp12-2026-11-28a";
  var IDLE_MS = 15000;
  var PREFIX = "partysync:queue:";
  var send = null;          // function(body) set by receiver.js
  var lastSig = "";
  var idleTimer = 0;
  var reported = 0;

  function ctx() { return cast.framework.CastReceiverContext.getInstance(); }

  function touchSupported() {
    try { var c = ctx().getDeviceCapabilities(); return !!(c && c.touch_input_supported); } catch (e) { return false; }
  }

  function setSender(fn) { send = fn; }

  function awake() { return document.body.classList.contains("ps-awake"); }

  function wake(ev) {
    if (!touchSupported()) return;
    var was = awake();
    document.body.classList.add("ps-awake");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(function () {
      document.body.classList.remove("ps-awake");
      if (window.PartySyncScreens) window.PartySyncScreens.render();
    }, IDLE_MS);
    if (!was && window.PartySyncScreens) window.PartySyncScreens.render();
    if (reported < 3 && send && ev) {
      reported++;
      var t = ev.touches && ev.touches[0];
      var x = t ? t.clientX : ev.clientX, y = t ? t.clientY : ev.clientY;
      var path = ev.composedPath ? ev.composedPath() : [];
      var top = path.length ? path[0] : ev.target;
      try {
        send({ type: "touch", version: VERSION, kind: ev.type, x: Math.round(x || 0), y: Math.round(y || 0),
               target: top && top.tagName ? top.tagName.toLowerCase() : "?", wasAwake: was });
      } catch (e) {}
    }
  }

  ["touchstart", "pointerdown", "mousedown", "click"].forEach(function (k) {
    document.addEventListener(k, wake, { capture: true, passive: true });
  });

  function browseItems(q) {
    var ui = cast.framework.ui;
    return (q.items || []).slice(0, 20).map(function (it) {
      var b = new ui.BrowseItem();
      b.entity = String(it.entity || "");
      b.title = String(it.title || "");
      b.subtitle = String(it.artist || "");
      if (it.art && String(it.art).indexOf("https://") === 0) b.image = new cast.framework.messages.Image(String(it.art));
      b.imageType = ui.BrowseImageType.MUSIC_TRACK;
      return b;
    });
  }

  /* Called with every `screen` message. Missing/empty queue clears the carousel. */
  function update(q) {
    if (!touchSupported()) return { touch: false };
    var items = q && q.items && q.items.length ? q.items : [];
    var sig = items.map(function (i) { return i.entity; }).join("|");
    if (sig === lastSig) return { touch: true, queue: items.length };
    lastSig = sig;
    try {
      var controls = cast.framework.ui.Controls.getInstance();
      if (!items.length) { controls.setBrowseContent(null); return { touch: true, queue: 0 }; }
      var bc = new cast.framework.ui.BrowseContent();
      bc.title = "Up next";
      bc.items = browseItems(q);
      bc.targetAspectRatio = cast.framework.ui.BrowseImageAspectRatio.SQUARE_1_TO_1;
      controls.setBrowseContent(bc);
      return { touch: true, queue: items.length };
    } catch (e) { return { touch: true, queue: items.length, error: String(e) }; }
  }

  /* LOAD interceptor helper: true when this LOAD was a carousel tap (already forwarded). */
  function claimLoad(req) {
    var ent = req && req.media && typeof req.media.entity === "string" ? req.media.entity : "";
    if (ent.indexOf(PREFIX) !== 0) return false;
    if (send) { try { send({ type: "queuePick", version: VERSION, entity: ent }); } catch (e) {} }
    wake(null);
    return true;
  }

  window.PartySyncTouch = { update: update, claimLoad: claimLoad, setSender: setSender, awake: awake, version: VERSION };
})();
