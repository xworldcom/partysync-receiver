/* PartySync URL stream picture. Drawn in a muted second <video> over the
 * live WAV session so a Hub keeps playing house music from its own speaker.
 * The CAF media element is never LOADed, paused, or sought by this file.
 *   urlVideo: { id, ready, audioMode, mediaTime, t0, rungs: [{id,url,height,fps,codec,container}] }
 * audioMode "stream": lock the picture to the WAV playhead (same soundtrack).
 * audioMode "keep": lock the picture to mediaTime + (now − t0) on the house clock.
 */
(function () {
  "use strict";
  var VERSION = "pp15-2026-11-29h";
  var HLS_SRC = (window.PARTYSYNC_RECEIVER_BASE || "") + "vendor/hls.light.min.js?v=1.7.4";
  var DEADBAND = 0.040;
  var SEEK_THRESHOLD = 0.180;
  var MIN_RATE = 0.97, MAX_RATE = 1.03;
  var cur = null, state = "off", path = "none", send = null, hls = null, hlsPromise = null;
  var layer, video, chosen = null, playErr = "", recovered = false, lastMedia = 0, lastT0 = 0;

  function css() {
    var s = document.createElement("style");
    s.textContent = [
      "#ps-urlvideo{position:fixed;inset:0;z-index:2147483003;display:none;background:#000;pointer-events:none}",
      "#ps-urlvideo.on{display:block}",
      "#ps-urlvideo video{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;background:#000}",
      "body.ps-urlvideo touch-controls{display:none !important}",
      "body.ps-urlvideo.ps-touch cast-media-player{display:none !important}",
      "body.ps-urlvideo cast-media-player{position:fixed;left:0;top:0;width:1px;height:1px;opacity:0;overflow:hidden;z-index:0;pointer-events:none}"
    ].join("\n");
    document.head.appendChild(s);
  }

  function build() {
    css();
    layer = document.createElement("div"); layer.id = "ps-urlvideo";
    video = document.createElement("video"); video.id = "ps-url-video";
    video.muted = true; video.defaultMuted = true; video.autoplay = true;
    video.setAttribute("muted", ""); video.setAttribute("playsinline", "");
    layer.appendChild(video);
    document.body.appendChild(layer);
    video.addEventListener("playing", function () {
      if (cur) setState("playing", path);
    });
    video.addEventListener("canplay", tryPlay);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) tryPlay();
    });
  }

  function cafVideo() {
    return document.querySelector("video:not(#ps-mirror-video):not(#ps-url-video)");
  }

  function wavPlayhead() {
    var v = cafVideo();
    if (v && isFinite(v.currentTime)) return v.currentTime;
    try {
      var t = cast.framework.CastReceiverContext.getInstance().getPlayerManager().getCurrentTimeSec();
      if (typeof t === "number" && isFinite(t)) return t;
    } catch (e) {}
    return 0;
  }

  function canDisplay(c, mime) {
    try { return !!c.canDisplayType(mime); } catch (e) { return false; }
  }

  function modelCap(model) {
    var m = String(model || "").toLowerCase();
    try {
      var ua = (navigator && navigator.userAgent || "").toLowerCase();
      m = m + " " + ua;
    } catch (e) {}
    if (m.indexOf("nest hub max") >= 0) return { maxHeight: 720, maxFps: 30, hevc: false };
    if (m.indexOf("nest hub") >= 0 || m.indexOf("google home hub") >= 0 || m.indexOf("lenovo display") >= 0) {
      return { maxHeight: 720, maxFps: 60, hevc: false };
    }
    if (m.indexOf("jmgo") >= 0 || m.indexOf("bravia") >= 0 || m.indexOf("google tv") >= 0
        || m.indexOf("chromecast ultra") >= 0 || m.indexOf("android tv") >= 0 || m.indexOf("streamer") >= 0) {
      return { maxHeight: 2160, maxFps: 60, hevc: true };
    }
    if (m.indexOf("chromecast") >= 0) return { maxHeight: 1080, maxFps: 30, hevc: false };
    return null;
  }

  function caps() {
    var model = "";
    try {
      var c = cast.framework.CastReceiverContext.getInstance();
      var dev = c.getDeviceCapabilities && c.getDeviceCapabilities();
      if (dev) {
        model = String(dev.display_device || dev.device_type || dev["display.device"] || "");
      }
      try {
        var name = (c.getApplicationData && c.getApplicationData()) || {};
        model = model || String(name.deviceName || "");
      } catch (e) {}
      // CAF takes one MIME string, e.g. video/mp4; codecs="avc1.640028".
      // The two-argument form was ignored, so every screen looked 4K-capable
      // and a Nest Hub fetched 1080p from the ladder.
      var ok = function (codec) {
        var mime = 'video/mp4; codecs="' + codec + '"';
        return canDisplay(c, mime);
      };
      var h264_720 = ok("avc1.64001F") || ok("avc1.4D401F") || ok("avc1.42E01E");
      var h264_1080 = ok("avc1.640028") || ok("avc1.640029") || ok("avc1.4D4028");
      var h264_4k = ok("avc1.640032") || ok("avc1.640033");
      var hevc = ok("hvc1.1.6.L150.B0") || ok("hvc1.1.6.L153.B0") || ok("hev1.1.6.L153.B0");
      var maxHeight = hevc || h264_4k ? 2160 : (h264_1080 ? 1080 : (h264_720 ? 720 : 0));
      var maxFps = 60;
      var mc = modelCap(model);
      if (mc) {
        if (maxHeight === 0 || mc.maxHeight < maxHeight) maxHeight = mc.maxHeight;
        if (mc.maxFps < maxFps) maxFps = mc.maxFps;
        if (!mc.hevc) hevc = false;
        model = model || "model-cap";
      }
      if (maxHeight === 0) maxHeight = 720;
      return { model: model, maxHeight: maxHeight, maxFps: maxFps, h264: h264_720 || h264_1080 || h264_4k || true, hevc: !!hevc };
    } catch (e) {
      var fb = modelCap(model) || { maxHeight: 720, maxFps: 60, hevc: false };
      return { model: model, maxHeight: fb.maxHeight, maxFps: fb.maxFps, h264: true, hevc: !!fb.hevc };
    }
  }

  function pick(rungs, c) {
    var allowed = (rungs || []).filter(function (r) {
      if ((r.height || 0) > c.maxHeight) return false;
      if ((r.fps || 0) > c.maxFps) return false;
      if (r.codec === "hevc") return !!c.hevc;
      if (r.codec === "h264") return c.h264 !== false;
      return false;
    });
    allowed.sort(function (a, b) {
      if (a.height !== b.height) return a.height - b.height;
      return (a.fps || 0) - (b.fps || 0);
    });
    // Never fall back to a taller rung the device cannot show.
    return allowed.length ? allowed[allowed.length - 1] : null;
  }

  function ack(reason) {
    if (!send) return;
    try {
      send({
        type: "urlVideoAck", version: VERSION, id: cur && cur.id, state: state, path: path,
        reason: reason || "", rung: chosen && chosen.id, caps: caps(),
        playhead: video && isFinite(video.currentTime) ? video.currentTime : 0,
        wav: wavPlayhead(),
        target: (function () { var t = targetTime(); return t == null ? null : t; })(),
        lip: (function () {
          var t = targetTime();
          var p = video && isFinite(video.currentTime) ? video.currentTime : null;
          return (t == null || p == null) ? null : p - t;
        })(),
        latency: (hls && hls.latency != null && isFinite(hls.latency)) ? hls.latency : null,
        audioDelayMs: (cur && cur.audioDelayMs) || 0,
        vis: document.visibilityState
      });
    } catch (e) {}
  }

  function setState(s, p, reason) {
    if (s === state && p === path && !reason) return;
    state = s; path = p; ack(reason);
  }

  function show(on) {
    layer.classList.toggle("on", on);
    document.body.classList.toggle("ps-urlvideo", on);
    if (window.PartySyncScreens) { try { window.PartySyncScreens.render(); } catch (e) {} }
  }

  function tryPlay() {
    if (!cur || !video || !video.paused) return;
    try {
      var p = video.play();
      if (p && p.catch) p.catch(function (e) { playErr = (e && e.name) || "rejected"; });
    } catch (e) { playErr = e.name || "threw"; }
  }

  function loadHls() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (hlsPromise) return hlsPromise;
    hlsPromise = new Promise(function (resolve, reject) {
      var s = document.createElement("script");
      s.src = HLS_SRC;
      s.onload = function () { window.Hls ? resolve(window.Hls) : reject(new Error("no Hls")); };
      s.onerror = function () { hlsPromise = null; reject(new Error("load failed")); };
      document.head.appendChild(s);
    });
    return hlsPromise;
  }

  function stopVideo() {
    if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
    try { video.pause(); } catch (e) {}
    video.removeAttribute("src");
    try { video.load(); } catch (e) {}
  }

  function teardown() {
    stopVideo();
    if (cur) { state = "off"; path = "none"; ack(); }
    cur = null; chosen = null;
    show(false);
  }

  function startVideo(rung) {
    chosen = rung;
    recovered = false;
    setState("loading", "hls.js");
    loadHls().then(function (Hls) {
      if (!cur || !rung) return;
      if (Hls.isSupported()) {
        path = "hls.js";
        var cfg = {
          enableWorker: true, lowLatencyMode: false,
          liveDurationInfinity: false, startPosition: 0,
          liveSyncDurationCount: 30, liveMaxLatencyDurationCount: 60,
          maxBufferLength: 30, backBufferLength: 30, capLevelToPlayerSize: false
        };
        if (rung.container === "fmp4") {
          /* hls.js handles fMP4 by default when the playlist says it. */
        }
        hls = new Hls(cfg);
        hls.on(Hls.Events.ERROR, function (_e, d) {
          if (!d || !d.fatal) return;
          if (d.type === Hls.ErrorTypes.MEDIA_ERROR && !recovered) {
            recovered = true; try { hls.recoverMediaError(); } catch (e) {}
            return;
          }
          setState("error", path, (d.type || "err") + " " + (d.details || ""));
        });
        hls.loadSource(rung.url);
        hls.attachMedia(video);
      } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
        path = "native";
        video.src = rung.url;
      } else {
        setState("error", "none", "no MSE or native HLS");
        return;
      }
      ack();
      tryPlay();
    }, function (err) {
      setState("error", "none", (err && err.message) || "hls.js failed");
    });
  }

  function audioDelaySec() { return (cur && cur.audioDelayMs ? Number(cur.audioDelayMs) : 0) / 1000; }

  function houseUnix() {
    var c = window.PartySyncHouseClock;
    if (c && c.ready && c.ready()) {
      var t = c.unixNow();
      if (typeof t === "number" && isFinite(t)) return t;
    }
    return Date.now() / 1000;
  }

  function targetTime() {
    if (!cur) return null;
    // Always follow the pinned house clock, not the WAV playhead. The WAV
    // currentTime is the session clock (often minutes into a party) and is
    // not the remux media time — using it as the picture target made lip=
    // hundreds of seconds off whenever audioMode was "stream".
    var media = Number(cur.mediaTime), t0 = Number(cur.t0);
    if (!isFinite(media) || !isFinite(t0) || t0 <= 0) return null;
    return media + Math.max(0, houseUnix() - t0) - audioDelaySec();
  }

  function tick() {
    if (!cur || !video || state === "off") return;
    var target = targetTime();
    if (target == null || !isFinite(target) || !isFinite(video.currentTime)) return;
    var err = video.currentTime - target;
    if (Math.abs(err) < DEADBAND) { video.playbackRate = 1; return; }
    if (Math.abs(err) >= SEEK_THRESHOLD) {
      try { video.currentTime = Math.max(0, target); } catch (e) {}
      video.playbackRate = 1;
      return;
    }
    var delta = Math.max(-0.03, Math.min(0.03, err * (0.03 / 0.150)));
    video.playbackRate = Math.max(MIN_RATE, Math.min(MAX_RATE, 1 - delta));
  }

  function update(m, sender) {
    send = sender || send;
    var next = m && typeof m.id === "string"
      ? {
          id: m.id, ready: m.ready !== false, audioMode: m.audioMode === "keep" ? "keep" : "stream",
          mediaTime: Number(m.mediaTime) || 0, t0: Number(m.t0) || 0,
          rungs: Array.isArray(m.rungs) ? m.rungs : [], title: m.title || "",
          audioDelayMs: Math.max(0, Number(m.audioDelayMs) || 0),
          houseLeadMs: Math.max(0, Number(m.houseLeadMs) || 0)
        }
      : null;
    if (!next) { if (cur) teardown(); return status(); }
    if (cur && cur.id === next.id && cur.t0 > 0) {
      next.mediaTime = cur.mediaTime;
      next.t0 = cur.t0;
    }
    lastMedia = next.mediaTime; lastT0 = next.t0;
    if (cur && cur.id === next.id) {
      cur = next;
      if (!chosen && next.ready && next.rungs.length) startVideo(pick(next.rungs, caps()));
      else ack();
      return status();
    }
    if (cur) stopVideo();
    cur = next; state = "off"; path = "none"; playErr = ""; chosen = null;
    show(true);
    if (!cur.ready || !cur.rungs.length) { setState("loading", "none", "starting"); return status(); }
    startVideo(pick(cur.rungs, caps()));
    return status();
  }

  function status() {
    return { urlVideo: cur ? cur.id : null, urlState: state, urlPath: path, urlRung: chosen && chosen.id, videoCaps: caps() };
  }
  function active() { return !!cur; }

  build();
  setInterval(tick, 400);
  setInterval(function () { if (cur && state !== "off") ack(); }, 10000);
  window.PartySyncUrlVideo = { update: update, active: active, status: status, caps: caps, pick: pick, modelCap: modelCap, version: VERSION };
})();
