/* PartySync audio-only screen styles + party QR (PP-8, PP-16).
 * pp59: the party QR is ONE top-most layer (#ps-qr, above every other layer of ours: styles, mirror, URL
 * video, the Hub's Up next). It draws over any picture (combined HLS stream, seamless mirror, URL video,
 * styles, album art) whenever the Mac's `screen` message carries `qr.over`; an older Mac (no `over`) keeps
 * the old rule (not under a picture). It is pointer-events:none, so touches reach the Hub's Up next panel
 * and the page below; it sits bottom-right with a 6% overscan margin (Hubs keep their old 4vmin corner) and never over the Hub's controls
 * (Up next is top-left, 36vw wide). Exactly one #ps-qr element exists (build() and render() remove strays).
 * PP-16: on touch displays (Nest Hub) the Cast framework injects a full-screen
 * <touch-controls> layer (and its default player UI) over the page while a media
 * session plays, which covers these layers. Home Assistant Cast, Music Assistant
 * and others hide it the same way. We hide it only while we are drawing, never
 * touch the media session, and report what is on top (diag) back to the Mac.
 * Shown only while the receiver is NOT playing video. Visuals are tempo-free:
 * the WAV plays from the Mac over plain http without CORS headers, and routing
 * it through Web Audio (createMediaElementSource) would either output silence
 * (cross-origin) or move the audio path the sync loop measures. */
(function () {
  "use strict";
  var VERSION = "pp61-2026-12-09";
  var state = { style: "none", lite: false, qr: null, np: null };
  var root, layers = {}, qrBox, qrImg, qrLabel, raf = 0, lastFrame = 0, weather = null, weatherAt = 0;

  function el(tag, cls, parent) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    (parent || document.body).appendChild(e);
    return e;
  }

  function css() {
    var s = document.createElement("style");
    s.textContent = [
      "#ps-root{position:fixed;inset:0;z-index:2147483000;display:none;overflow:hidden;background:#000;color:#fff;font-family:'Google Sans',Roboto,Helvetica,Arial,sans-serif}",
      "#ps-root.on{display:block}",
      "#ps-root,.ps-layer{pointer-events:none}",
      "body.ps-overlay touch-controls{display:none !important}",
      "body.ps-cover.ps-touch cast-media-player{display:none !important}",
      ".ps-layer{position:absolute;inset:0;display:none}",
      ".ps-layer.on{display:block}",
      "#ps-viz canvas{width:100%;height:100%;display:block}",
      "#ps-wash{background:linear-gradient(120deg,#ff3d7f,#7a5cff,#00c2ff,#00e39a,#ffcc00,#ff3d7f);background-size:600% 600%;animation:ps-wash 40s ease-in-out infinite}",
      "#ps-wash.lite{animation-duration:60s}",
      "@keyframes ps-wash{0%{background-position:0% 50%}50%{background-position:100% 50%}100%{background-position:0% 50%}}",
      "#ps-np{display:none;align-items:center;justify-content:center;gap:5vw;padding:0 7vw;box-sizing:border-box}",
      "#ps-np.on{display:flex}",
      "#ps-np .bg{position:absolute;inset:-10%;background-size:cover;background-position:center;filter:blur(60px) brightness(.45);transform:scale(1.1)}",
      "#ps-np.lite .bg{filter:none;opacity:.25}",
      "#ps-np .art{position:relative;width:38vmin;height:38vmin;border-radius:2vmin;background:#222 center/cover;box-shadow:0 2vmin 6vmin rgba(0,0,0,.6);flex:none}",
      "#ps-np .txt{position:relative;max-width:50vw}",
      "#ps-np .t{font-size:6vmin;font-weight:700;line-height:1.1;margin-bottom:2vmin}",
      "#ps-np .a{font-size:4vmin;opacity:.85}",
      "#ps-np .al{font-size:3vmin;opacity:.6;margin-top:1vmin}",
      "#ps-clock{display:none;flex-direction:column;align-items:center;justify-content:center;background:radial-gradient(circle at 30% 20%,#1d2b53,#000 70%)}",
      "#ps-clock.on{display:flex}",
      "#ps-clock .time{font-size:24vmin;font-weight:300;letter-spacing:-.5vmin}",
      "#ps-clock .date{font-size:5vmin;opacity:.75}",
      "#ps-clock .wx{font-size:6vmin;margin-top:4vmin;opacity:.9}",
      "#ps-qr{position:fixed;right:6vw;bottom:6vh;z-index:2147483005;pointer-events:none;display:block;opacity:0;visibility:hidden;transition:opacity .35s ease,visibility 0s linear .35s;background:#fff;border-radius:2vmin;padding:2vmin;text-align:center;color:#111;font:600 2.6vmin 'Google Sans',Roboto,Arial,sans-serif}",
      "#ps-qr.on{opacity:1;visibility:visible;transition:opacity .35s ease,visibility 0s}",
      /* Hubs are built-in screens (no overscan): keep their old 4vmin corner so the Now playing text and Up next layout are unchanged. */
      "body.ps-touch #ps-qr{right:4vmin;bottom:4vmin}",
      "#ps-qr img{display:block;width:24vmin;height:24vmin;image-rendering:pixelated;margin-bottom:1vmin}"
    ].join("\n");
    document.head.appendChild(s);
  }

  function build() {
    css();
    root = el("div"); root.id = "ps-root";
    layers.visualizer = el("div", "ps-layer", root); layers.visualizer.id = "ps-viz";
    var c = el("canvas", "", layers.visualizer); layers.canvas = c;
    layers.colorWash = el("div", "ps-layer", root); layers.colorWash.id = "ps-wash";
    layers.nowPlaying = el("div", "ps-layer", root); layers.nowPlaying.id = "ps-np";
    layers.npBg = el("div", "bg", layers.nowPlaying);
    layers.npArt = el("div", "art", layers.nowPlaying);
    var txt = el("div", "txt", layers.nowPlaying);
    layers.npT = el("div", "t", txt); layers.npA = el("div", "a", txt); layers.npAl = el("div", "al", txt);
    layers.clockWeather = el("div", "ps-layer", root); layers.clockWeather.id = "ps-clock";
    layers.time = el("div", "time", layers.clockWeather);
    layers.date = el("div", "date", layers.clockWeather);
    layers.wx = el("div", "wx", layers.clockWeather);
    /* pp59: one QR element, ever. A second copy of this script (or an old build's leftover) must not add another. */
    var stray = document.querySelectorAll("#ps-qr");
    for (var i = 0; i < stray.length; i++) if (stray[i].parentNode) stray[i].parentNode.removeChild(stray[i]);
    qrBox = el("div"); qrBox.id = "ps-qr";
    qrImg = el("img", "", qrBox); qrImg.alt = "";
    /* pp61: the card fades in only once its image has decoded (no empty card flash). */
    qrImg.addEventListener("load", function () { render(); });
    qrLabel = el("div", "", qrBox);
  }

  function isVideoPlaying() {
    try {
      var pm = cast.framework.CastReceiverContext.getInstance().getPlayerManager();
      var mi = pm.getMediaInformation();
      if (!mi) return false;
      var ct = String(mi.contentType || "").toLowerCase();
      var id = String(mi.contentId || mi.contentUrl || "").toLowerCase();
      if (ct.indexOf("video") === 0 || ct.indexOf("mpegurl") >= 0 || /\.(m3u8|mp4|mov|m4v|webm)(\?|$)/.test(id)) return true;
      return false;
    } catch (e) { return false; }
  }

  function touchSupported() {
    try {
      var caps = cast.framework.CastReceiverContext.getInstance().getDeviceCapabilities();
      return !!(caps && caps.touch_input_supported);
    } catch (e) { return false; }
  }

  /* Our layers are pointer-events:none (elementFromPoint would skip them), so allow hits for this one
   * synchronous probe and restore at once. */
  function topAt(x, y) {
    var prev = [root.style.pointerEvents, qrBox.style.pointerEvents];
    root.style.pointerEvents = "auto"; qrBox.style.pointerEvents = "auto";
    var e = document.elementFromPoint(x, y);
    root.style.pointerEvents = prev[0]; qrBox.style.pointerEvents = prev[1];
    return e ? e.tagName.toLowerCase() + (e.id ? "#" + e.id : "") : "none";
  }

  /* What is actually on screen, for the Mac log: the element on top at the centre and at the QR,
   * the framework's overlay (display, z-index) and the viewport. Strings and numbers only. */
  function diag() {
    var d = {};
    try {
      d.view = window.innerWidth + "x" + window.innerHeight + "@" + (window.devicePixelRatio || 1);
      d.vis = document.visibilityState;
      d.focus = document.hasFocus();
      d.touch = touchSupported();
      var tc = document.querySelector("touch-controls");
      if (tc) { var cs = getComputedStyle(tc); d.touchControls = cs.display + "/z" + cs.zIndex; } else d.touchControls = "absent";
      var cmp = document.querySelector("cast-media-player");
      d.player = cmp ? getComputedStyle(cmp).display : "absent";
      d.rootDisplay = getComputedStyle(root).display;
      d.top = topAt(window.innerWidth / 2, window.innerHeight / 2);
      if (qrBox.classList.contains("on")) {
        var r = qrBox.getBoundingClientRect();
        d.qrRect = Math.round(r.left) + "," + Math.round(r.top) + " " + Math.round(r.width) + "x" + Math.round(r.height);
        d.qrTop = topAt(r.left + r.width / 2, r.top + r.height / 2);
        d.qrImg = (qrImg.complete && qrImg.naturalWidth > 0) ? "loaded" : "not-loaded";
      }
      d.qrCount = document.querySelectorAll("#ps-qr").length;
      d.qrPointer = getComputedStyle(qrBox).pointerEvents;
      d.qrZ = getComputedStyle(qrBox).zIndex;
    } catch (e) { d.error = String(e); }
    return d;
  }

  /* PP-18: a seamless mirror (mirror.js) covers the screen; stop drawing styles/QR under it. */
  function mirrorOn() {
    return !!(window.PartySyncMirror && window.PartySyncMirror.active());
  }

  function urlVideoOn() {
    return !!(window.PartySyncUrlVideo && window.PartySyncUrlVideo.active());
  }

  /* pp29e: a combined (HLS) screen whose picture is off (style chosen
   * mid-party) keeps the m3u8 loaded for its audio; the Mac sends
   * pictureOff so the style / art is drawn over the black picture. */
  function videoCovers() { return isVideoPlaying() && !state.pictureOff; }

  /* The QR shows over any picture when the Mac says so (qr.over); otherwise only with no picture (old Mac). */
  function qrWanted(video) {
    var q = state.qr;
    return !!(q && q.image) && (q.over === true || !video);
  }

  /* pp61: the image for THIS qr is decoded (src matches and has pixels). */
  function qrImgReady(q) {
    return !!(q && q.image) && qrImg.getAttribute("src") === q.image && qrImg.complete && qrImg.naturalWidth > 0;
  }

  /* One #ps-qr per page: drop any other copy and keep ours. */
  function dedupeQR() {
    var all = document.querySelectorAll("#ps-qr");
    if (all.length <= 1) return;
    for (var i = 0; i < all.length; i++) if (all[i] !== qrBox && all[i].parentNode) all[i].parentNode.removeChild(all[i]);
  }

  function render() {
    var video = videoCovers() || mirrorOn() || urlVideoOn();
    var show = !video && state.style !== "none";
    root.classList.toggle("on", show);
    var qrOn = !video && !!(state.qr && state.qr.image);
    document.body.classList.toggle("ps-overlay", show || qrOn);
    dedupeQR();
    document.body.classList.toggle("ps-cover", show);
    document.body.classList.toggle("ps-touch", touchSupported());
    ["visualizer", "colorWash", "nowPlaying", "clockWeather"].forEach(function (k) {
      layers[k].classList.toggle("on", show && state.style === k);
    });
    layers.colorWash.classList.toggle("lite", state.lite);
    layers.nowPlaying.classList.toggle("lite", state.lite);
    var q = state.qr;
    if (q && q.image && qrImg.getAttribute("src") !== q.image) qrImg.setAttribute("src", q.image);
    qrBox.classList.toggle("on", qrWanted(video) && qrImgReady(q));
    qrLabel.textContent = (q && q.label) || "";
    renderNowPlaying();
    tickClock();
    if (window.PartySyncTouch && window.PartySyncTouch.render) window.PartySyncTouch.render();
    if (show && state.style === "visualizer") startViz(); else stopViz();
  }

  function renderNowPlaying() {
    var np = state.np;
    var title = np && np.title ? np.title : "PartySync";
    layers.npT.textContent = title;
    layers.npA.textContent = np && np.artist ? np.artist : (np ? "" : "Live from the Mac mini");
    layers.npAl.textContent = np && np.album ? np.album : "";
    var art = np && np.art ? "url(\"" + np.art.replace(/"/g, "") + "\")" : "";
    layers.npArt.style.backgroundImage = art;
    layers.npBg.style.backgroundImage = art;
  }

  // ---- Clock + weather (Open-Meteo, location from the receiver's IP via GeoJS; clock alone if either fails)
  var WX = { 0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Cloudy", 45: "Fog", 48: "Fog", 51: "Drizzle", 53: "Drizzle", 55: "Drizzle", 61: "Rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain", 71: "Snow", 73: "Snow", 75: "Heavy snow", 77: "Snow", 80: "Showers", 81: "Showers", 82: "Heavy showers", 85: "Snow showers", 86: "Snow showers", 95: "Thunderstorm", 96: "Thunderstorm", 99: "Thunderstorm" };
  function fetchWeather() {
    if (Date.now() - weatherAt < 15 * 60 * 1000) return;
    weatherAt = Date.now();
    fetch("https://get.geojs.io/v1/ip/geo.json").then(function (r) { return r.json(); }).then(function (g) {
      var url = "https://api.open-meteo.com/v1/forecast?latitude=" + encodeURIComponent(g.latitude) + "&longitude=" + encodeURIComponent(g.longitude) + "&current=temperature_2m,weather_code&timezone=auto";
      return fetch(url).then(function (r) { return r.json(); }).then(function (w) {
        if (w && w.current) weather = { t: Math.round(w.current.temperature_2m), c: WX[w.current.weather_code] || "", city: g.city || "" };
        tickClock();
      });
    }).catch(function () { weather = null; });
  }
  function tickClock() {
    if (state.style !== "clockWeather") return;
    var d = new Date();
    layers.time.textContent = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    layers.date.textContent = d.toLocaleDateString([], { weekday: "long", month: "long", day: "numeric" });
    layers.wx.textContent = weather ? (weather.t + "°  " + weather.c + (weather.city ? "  ·  " + weather.city : "")) : "";
    fetchWeather();
  }

  // ---- Visualizer: tempo-free (not driven by the audio; see header)
  function startViz() { if (!raf) raf = requestAnimationFrame(drawViz); }
  function stopViz() { if (raf) cancelAnimationFrame(raf); raf = 0; }
  function drawViz(ts) {
    raf = requestAnimationFrame(drawViz);
    var minGap = state.lite ? 50 : 16; // lite: ~20 fps on Nest Hubs
    if (ts - lastFrame < minGap) return;
    lastFrame = ts;
    var c = layers.canvas, dpr = state.lite ? 1 : Math.min(2, window.devicePixelRatio || 1);
    var w = Math.floor(c.clientWidth * dpr), h = Math.floor(c.clientHeight * dpr);
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    var g = c.getContext("2d"), t = ts / 1000;
    g.fillStyle = state.lite ? "#000" : "rgba(0,0,0,0.25)";
    g.fillRect(0, 0, w, h);
    var n = state.lite ? 36 : 96, cx = w / 2 + Math.sin(t * 0.05) * w * 0.05, cy = h / 2 + Math.cos(t * 0.04) * h * 0.05;
    var r0 = Math.min(w, h) * 0.16, span = Math.min(w, h) * 0.3, hue0 = (t * 12) % 360;
    g.lineCap = "round";
    g.lineWidth = Math.max(2, (Math.PI * 2 * r0 / n) * 0.55);
    for (var i = 0; i < n; i++) {
      var a = (i / n) * Math.PI * 2 + t * 0.15;
      var e = 0.5 + 0.25 * Math.sin(t * 1.7 + i * 0.37) + 0.15 * Math.sin(t * 2.9 + i * 1.13) + 0.1 * Math.sin(t * 0.7 + i * 2.1);
      var len = r0 * 0.15 + span * Math.max(0.05, e);
      g.strokeStyle = "hsl(" + ((hue0 + i * (360 / n)) % 360) + ",90%,60%)";
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
      g.lineTo(cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len));
      g.stroke();
    }
    if (!state.lite) {
      g.beginPath();
      g.arc(cx, cy, r0 * (0.9 + 0.05 * Math.sin(t * 1.3)), 0, Math.PI * 2);
      g.strokeStyle = "hsla(" + hue0 + ",90%,70%,0.6)";
      g.lineWidth = 3 * dpr;
      g.stroke();
    }
  }

  function update(msg) {
    state.style = ["visualizer", "nowPlaying", "clockWeather", "colorWash"].indexOf(msg.style) >= 0 ? msg.style : "none";
    // The Mac decides (Nest Hub by model/name). A size guess flagged 1080p TVs (CAF reports a scaled viewport).
    state.lite = !!msg.lite;
    state.qr = msg.qr && typeof msg.qr.image === "string" && msg.qr.image.indexOf("data:image/png;base64,") === 0 ? msg.qr : null;
    /* pp59: `over` must be a real boolean true from the Mac. */
    state.np = msg.nowPlaying || null;
    state.pictureOff = msg.pictureOff === true;
    render();
    var video = videoCovers();
    var m = window.PartySyncMirror ? window.PartySyncMirror.status() : null;
    return { screensVersion: VERSION, style: state.style, lite: state.lite, video: video || urlVideoOn(), qr: qrWanted(video || mirrorOn() || urlVideoOn()), qrOver: true, mirror: m ? m.mirrorState + "/" + m.mirrorPath : "none", diag: diag() };
  }

  build();
  setInterval(render, 2000); // follows video load/unload and the minute
  /* For touch.js (pp13): which style is drawn and whether video or the mirror covers it. */
  function publicState() { return { style: state.style, covered: videoCovers() || mirrorOn() || urlVideoOn() }; }
  window.PartySyncScreens = { update: update, diag: diag, render: render, state: publicState, version: VERSION };
})();
