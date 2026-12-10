/* pp64f AUDIO EVICT: stranded audio left behind by Shaka's back-buffer
 * eviction, on the split AND the muxed single-SourceBuffer stream.
 * Shaka 5.3.6 StreamingEngine.evict_ removes [bufferStart, bufferStart +
 * overflow] with bufferStart = the VIDEO start. Chromium extends a video
 * removal to the next keyframe (SourceBufferStream::Remove ->
 * FindKeyframeAfterTimestamp); audio frames are all keyframes, so the audio
 * removal stops exactly at the requested end. Every eviction therefore leaves
 * the audio between that end and the next keyframe behind, and the next
 * eviction (again from video's start) never reaches back for it.
 *  - Split (Theator, transmuxed mp2t -> one audio + one video SourceBuffer):
 *    the slivers are separate ranges in the audio buffer (209 at 7.7 min).
 *    pp64e fixed this case by starting at that buffer's own first range.
 *  - Muxed (JMGO 4K rung, fMP4 with vide+soun tracks -> ONE SourceBuffer):
 *    SourceBuffer.buffered is the INTERSECTION of the track ranges
 *    (SourceBufferState::GetBufferedRanges), so it always shows one range
 *    that starts after the slivers. pp64e's ">1 range" guard never fired and
 *    the slivers piled up: renderer main thread 36% -> 71% of a core,
 *    rVFC callbacks 45 -> 13/s, buffer drained, re-LOAD every ~14 min
 *    (2026-12-10 05:09-05:51).
 * Fix (pp64f): a removal that lies wholly behind the playhead (finite end <=
 * currentTime) starts at 0, whatever buffered reports, so every track's
 * behind-playhead media up to that end goes with it. Same as hls.js
 * flushBackBuffer (BUFFER_FLUSHING startOffset 0). Untouched: removals whose
 * end is ahead of the playhead, Infinity clears, unknown playhead (NaN), and
 * already-from-0 removals. Same remove() calls, same count; the end never
 * moves; only media already behind the playhead is affected. */
(function (root) {
  function evictRemoveStart(start, end, playhead) {
    if (!isFinite(end) || !isFinite(playhead) || !(end <= playhead)) return start;
    if (!(isFinite(start) && start > 0 && end > start)) return start;
    return 0;
  }
  var stats = { removes: 0, widened: 0, last: null };
  function playheadOf() {
    try {
      var p = root.document && root.document.querySelector("cast-media-player");
      var v = p && p.shadowRoot && p.shadowRoot.querySelector("video");
      return v ? v.currentTime : NaN;
    } catch (e) { return NaN; }
  }
  function install(SB) {
    if (!SB || !SB.prototype || SB.prototype.__pp64fEvict) return false;
    var orig = SB.prototype.remove;
    SB.prototype.remove = function (start, end) {
      stats.removes++;
      try {
        var s = evictRemoveStart(start, end, playheadOf());
        if (s !== start) { stats.widened++; stats.last = [s, start, end]; start = s; }
      } catch (e) {}
      return orig.call(this, start, end);
    };
    SB.prototype.__pp64fEvict = true;
    return true;
  }
  root.PP64fEvict = { evictRemoveStart: evictRemoveStart, stats: stats, install: install };
  if (typeof SourceBuffer !== "undefined") install(SourceBuffer);
})(typeof window !== "undefined" ? window : this);
/* end pp64f AUDIO EVICT */

/* PartySync UTC / world-clock lock decision, pp28clock6.
 * Keep this block byte-identical at the top of receiver.js (the Pages loader
 * injects screens/mirror/urlvideo/touch/receiver.js only — never a 6th file).
 *
 * Target unix = UTC now − house lead − this room's constant delay.
 * error = frame PDT − target. Locked ("hold") when |error| < 0.25 s.
 * pp28clock6: inside the band keep centring toward 0 (rate 1 − 0.06·err, step
 * ≥ 0.4 %, on at 60 ms / off under 20 ms). pp28clock5 held at rate 1, so a
 * screen closing from behind at the 2 % floor parked at −250..−230 ms (18:39
 * run 2: Basement median −232, Theator −224, 12 drop-outs). Speed-up limit is
 * a starvation projection (ahead − (r−1)·4 s ≥ 1.0 s), not a fixed 1.5 s margin.
 *
 * Rules (pp28clock 12:17 test failures in brackets):
 *  - Never seek to the live edge. A seek target must sit inside an already
 *    buffered range AND inside the live seekable range, at least EDGE_MARGIN
 *    behind the end of both (one 1 s segment + Shaka's 0.5 s starving
 *    threshold). A target past that is clamped to the nearest safe buffered
 *    point toward the target, never past it. [Theator sought seekable.end −
 *    0.05, went STARVING and never resumed.]
 *  - Rate is only trusted once measured: the playhead's advance over a probe
 *    window is compared with what the requested rate should have produced.
 *    If the device ignores it, rate mode becomes "ignored" and gaps are
 *    closed by safe in-buffer seeks instead. [Basement asked for ~1.08× for
 *    50 s; error stayed −1854 ms ±1 ms.]
 *  - Speeding up is refused when the buffer ahead is under EDGE_MARGIN
 *    (it would just drain into a rebuffer at the edge): "edge-limited".
 *  - BUFFERING for > 3 s is recovered by seeking back into buffered media
 *    with at least the rebuffering goal ahead; never waits forever.
 *  - A seek that did not move the playhead backs off for 15 s (not repeated).
 *
 * pp28clock3 (pp28clock2 13:01 test in brackets):
 *  - Shaka's playable end (seekRange.end = availability end −
 *    manifest.defaultPresentationDelay) must sit ahead of the target.
 *    playableEndDelaySec() = lead + delay − EDGE_ROOM_SEC (2.75 s), floor
 *    0.75 s and never 0 (Shaka treats 0 as "unset" → 3 segments). Lead and
 *    room delays are unchanged; only Shaka's ceiling moves. [Basement stuck
 *    at −1150 ms: target 0.86 s past seekRange.end, 2.8 s inside buffer.]
 *  - Shaka cancels trickPlay (rate > 1, live) once floor(currentTime) ≥
 *    floor(seekRange.end). Rate > 1 is refused while seekable end is under
 *    SHAKA_CANCEL_ZONE_SEC ahead ("edge-limited") [pp28clock5: exact rule], and probe windows that
 *    touched that zone or saw a cancel are discarded, never "ignored".
 *  - "ignored" never latches: re-probe after REPROBE_MS. [mode flipped to
 *    ignored at 13:02:04 from Shaka's cancel, then edge-limited forever.]
 *  - Stall with enough buffered (ahead ≥ rebuffering goal) for > 3 s:
 *    play() once if paused, else nudge +0.25 s inside the buffer once, then
 *    back off 15 s. Every buffering tick says why recovery did / didn't fire.
 *    [Theator BUFFERING at 2.381 with 5.6 s ahead for 64 s; "stalled".]
 *
 * pp28clock4 (pp28clock3 17:13 test: room stuck at 0.18 s, err −893 ms):
 *  - The cancel-zone guard and room use Shaka's OWN seekRange end
 *    (obs.shakaSeekEnd) — the only range whose end cancels trickPlay
 *    (player.js setupTrickPlayEventListeners_) and clamps seeks
 *    (playhead.js reposition_). CAF's range is logged, not obeyed.
 *  - Shaka's seekRange.end = availability end − delay, and HLS availability
 *    end is a wall-clock extrapolation frozen at lockStartTime (hls_parser
 *    determineDuration_) minus the running max segment duration
 *    (presentation_timeline getLiveEdge_/notifySegments), so it can lag the
 *    newest real segment. playableEnd() sets the timeline's delay (and, only
 *    if delay would go below MIN_TL_DELAY_SEC, availabilityTimeOffset up to
 *    the newest listed segment) so Shaka's end = target + ROOM_SEC, never
 *    closer than NEWEST_MARGIN_SEC to the newest segment. Target unchanged.
 *
 * pp28clock5 (pp28clock4 17:42 test: best |err| 265 ms, 29 edge-limited,
 * 1 dead seek + 8 seek-noop ticks):
 *  - The 1.1 s cancel zone is replaced by Shaka's exact rule
 *    (player.js setupTrickPlayEventListeners_: live && rate > 1 &&
 *    floor(currentTime) >= floor(seekRange.end) → cancelTrickPlay), predicted
 *    one tick ahead: seekRange.end advances 1 s/s between ticks and the
 *    playhead r s/s, so the floors meet within a tick unless the gap stays
 *    ≥ 1 s: rate r is allowed iff (end − head) − (r − 1)·LOOKAHEAD_SEC ≥ 1.05.
 *    If the wanted rate would trip it, the largest rate that does not is used.
 *  - NEWEST_MARGIN_SEC 1.0 → 0.25: Shaka's seekRange.end only drives the
 *    trickPlay cancel and the seek clamp (playhead.js reposition_), not where
 *    the screen plays. [Capped end at target+0.67 → edge-limited near −0.3 s.]
 *  - A rate probe window in which Shaka buffered (stats.bufferingTime grew or
 *    isBuffering()) is not evidence and is discarded. [17:43:22 0.4 s rebuffer
 *    read as eff 0.76 → mode "ignored" → seek path.]
 *  - Seeks go to the media element (glue). CAF PlayerManager.seek drops a seek
 *    within 1 s of getCurrentTimeSec() ("ignore seek which tries to jump to too
 *    close time") and any seek while a previous one is pending. [17:43:25
 *    seek 77.58 → 78.29 (0.71 s) did nothing; the 3 startup seeks were ≥ 2.4 s.]
 */
(function (root) {
  var HOLD_SEC = 0.25;
  var MAX_RATE = 1.08;
  var MIN_RATE = 0.95;
  var RATE_GAIN = 0.06;
  var MIN_NUDGE = 0.02;
  var RATE_BAND_SEC = 4.0;
  var SEG_SEC = 1.0;
  var STARVE_SEC = 0.5;
  var EDGE_MARGIN_SEC = SEG_SEC + STARVE_SEC;
  var PROBE_SEC = 4.0;
  var PROBE_MIN_EXPECTED_SEC = 0.10;
  var RATE_IGNORED_RATIO = 0.25;
  var RATE_WORKS_RATIO = 0.5;
  var STALL_RECOVER_SEC = 3.0;
  var RECOVER_EVERY_MS = 5000;
  var SEEK_COOLDOWN_MS = 4000;
  var NOOP_BACKOFF_MS = 15000;
  var MIN_SEEK_MOVE_SEC = 0.10;
  var EPS = 0.01;
  var EDGE_ROOM_SEC = 2.75;
  var MIN_PRES_DELAY_SEC = 0.75;
  var LOOKAHEAD_SEC = 1.25;      // one combinedSync tick (1 s) + timer slack
  var CANCEL_EPS_SEC = 0.05;
  var REPROBE_MS = 12000;
  var NUDGE_SEC = 0.25;
  var STALL_REARM_MS = 15000;
  var ROOM_SEC = 2.0;
  var NEWEST_MARGIN_SEC = 0.25;
  var MIN_TL_DELAY_SEC = 0.05;
  // pp28clock6 centring: inside the 250 ms lock band keep steering toward 0.
  // Start when |err| ≥ TRIM_ON_SEC, stop below TRIM_OFF_SEC; smallest step TRIM_MIN.
  var TRIM_ON_SEC = 0.06;
  var TRIM_OFF_SEC = 0.02;
  var TRIM_MIN = 0.004;
  // Starvation projection (replaces the fixed 1.5 s "no speed-up" margin):
  // a rate r > 1 is allowed if, with no new segment for STARVE_HORIZON_SEC,
  // at least KEEP_AHEAD_SEC stays buffered: ahead − (r−1)·H ≥ KEEP.
  var STARVE_HORIZON_SEC = 4.0;
  var KEEP_AHEAD_SEC = 1.0;

  /* Shaka playable end controller. All in media seconds.
   * in: { availEnd, availOffset, targetMedia, newestEnd }
   * out: { delay, offset, seekEnd, wantEnd, limited } */
  function playableEnd(o) {
    if (!o || !isFinite(o.availEnd) || !isFinite(o.targetMedia) || !isFinite(o.newestEnd)) return null;
    var off0 = isFinite(o.availOffset) ? o.availOffset : 0;
    var raw = o.availEnd - off0;
    var want = Math.min(o.targetMedia + ROOM_SEC, o.newestEnd - NEWEST_MARGIN_SEC);
    var need = Math.max(0, want + MIN_TL_DELAY_SEC - raw);
    var offset = Math.min(need, Math.max(0, o.newestEnd - raw));
    var avail = raw + offset;
    var delay = Math.max(MIN_TL_DELAY_SEC, avail - want);
    var seekEnd = avail - delay;
    return { delay: delay, offset: offset, seekEnd: seekEnd, wantEnd: want, limited: seekEnd < want - 0.05 };
  }

  /* Shaka manifest.defaultPresentationDelay for this room. Must be > 0:
   * hls_parser.js uses `if (config.defaultPresentationDelay)` and falls back
   * to 3 segments when it is 0. */
  /* Largest rate ≤ want that Shaka will not cancel before the next tick.
   * Shaka cancels on any timeupdate where floor(currentTime) >=
   * floor(seekRange.end) while rate > 1. Between our ticks seekRange.end
   * advances 1 s per wall second (presentation_timeline getLiveEdge_ uses
   * Date.now()), the playhead at r. Both cross every integer within a tick, so
   * the floors never meet iff the gap stays ≥ 1 s for the whole tick:
   *   (end − head) − (r − 1)·LOOKAHEAD_SEC ≥ 1 + CANCEL_EPS_SEC.
   * Returns want when want ≤ 1, null when no rate ≥ 1 + MIN_NUDGE is safe. */
  function cancelSafeRate(head, shEnd, want) {
    if (!(want > 1)) return want;
    if (shEnd == null || !isFinite(shEnd) || !isFinite(head)) return want;
    var gap = shEnd - head;
    var rMax = 1 + (gap - 1 - CANCEL_EPS_SEC) / LOOKAHEAD_SEC;
    if (rMax >= want) return want;
    if (rMax >= 1 + TRIM_MIN) return rMax;
    return null;
  }

  /* Largest rate ≤ want that keeps KEEP_AHEAD_SEC buffered after
   * STARVE_HORIZON_SEC with no new data. null when < 1 + TRIM_MIN. */
  function starveSafeRate(ahead, want) {
    if (!(want > 1)) return want;
    if (!isFinite(ahead)) return null;
    var rMax = 1 + (ahead - KEEP_AHEAD_SEC) / STARVE_HORIZON_SEC;
    if (rMax >= want) return want;
    if (rMax >= 1 + TRIM_MIN) return rMax;
    return null;
  }

  /* Centring rate inside the lock band: same gain as catch-up, at least
   * TRIM_MIN away from 1, never past MIN_RATE/MAX_RATE. */
  function trimRate(err) {
    var delta = -err * RATE_GAIN;
    if (delta > 0 && delta < TRIM_MIN) delta = TRIM_MIN;
    if (delta < 0 && delta > -TRIM_MIN) delta = -TRIM_MIN;
    if (delta > MAX_RATE - 1) delta = MAX_RATE - 1;
    if (delta < MIN_RATE - 1) delta = MIN_RATE - 1;
    return 1 + delta;
  }

  function playableEndDelaySec(houseLeadSec, deviceDelaySec) {
    var sit = Math.max(0, houseLeadSec > 0 ? houseLeadSec : 3.5) + Math.max(0, deviceDelaySec || 0);
    return Math.max(MIN_PRES_DELAY_SEC, sit - EDGE_ROOM_SEC);
  }

  function targetUnix(utcNow, houseLeadSec, deviceDelaySec) {
    return utcNow - Math.max(0, houseLeadSec) - Math.max(0, deviceDelaySec);
  }

  function errorSec(frameUnix, utcNow, houseLeadSec, deviceDelaySec) {
    return frameUnix - targetUnix(utcNow, houseLeadSec, deviceDelaySec);
  }

  function catchUpRate(err) {
    var delta = -err * RATE_GAIN;
    if (delta > MAX_RATE - 1) delta = MAX_RATE - 1;
    if (delta < MIN_RATE - 1) delta = MIN_RATE - 1;
    if (err <= -HOLD_SEC && delta < MIN_NUDGE) delta = MIN_NUDGE;
    if (err >= HOLD_SEC && delta > -MIN_NUDGE) delta = -MIN_NUDGE;
    return 1 + delta;
  }

  function cleanRanges(ranges) {
    var out = [];
    if (!ranges) return out;
    for (var i = 0; i < ranges.length; i++) {
      var r = ranges[i];
      if (r && isFinite(r.start) && isFinite(r.end) && r.end > r.start) out.push({ start: r.start, end: r.end });
    }
    out.sort(function (a, b) { return a.start - b.start; });
    return out;
  }

  function rangeAt(t, ranges) {
    for (var i = 0; i < ranges.length; i++) {
      if (t >= ranges[i].start - EPS && t <= ranges[i].end + EPS) return ranges[i];
    }
    return null;
  }

  /* pp28clock8: start of the next buffered range when it begins within
   * SMALL_GAP_SEC ahead of a playhead that is in no range; target = start + pad,
   * kept inside that range and the seekable window. Never backward. */
  var SMALL_GAP_SEC = 0.5;
  var GAP_JUMP_PAD_SEC = 0.1;
  function gapJumpTarget(head, ranges, seekable) {
    if (!isFinite(head) || rangeAt(head, ranges)) return null;
    for (var i = 0; i < ranges.length; i++) {
      var r = ranges[i];
      if (r.start <= head) continue;
      if (r.start - head > SMALL_GAP_SEC) return null;
      var to = r.start + GAP_JUMP_PAD_SEC;
      if (to >= r.end) return null;
      if (seekable && isFinite(seekable.end) && to > seekable.end) return null;
      return to;
    }
    return null;
  }

  function bufferAhead(head, ranges) {
    var r = rangeAt(head, ranges);
    return r ? Math.max(0, r.end - head) : 0;
  }

  /* Safe window inside one buffered range: [start+0.1, end − margin], also
   * cut to [seekable.start+0.1, seekable.end − margin] when seekable is known. */
  function safeWindows(ranges, seekable, margin) {
    var out = [];
    for (var i = 0; i < ranges.length; i++) {
      var lo = ranges[i].start + MIN_SEEK_MOVE_SEC;
      var hi = ranges[i].end - margin;
      if (seekable && isFinite(seekable.start) && isFinite(seekable.end) && seekable.end > seekable.start) {
        lo = Math.max(lo, seekable.start + MIN_SEEK_MOVE_SEC);
        hi = Math.min(hi, seekable.end - margin);
      }
      if (hi >= lo) out.push({ lo: lo, hi: hi });
    }
    return out;
  }

  /* Nearest safe point to `desired`. Because it is a clamp into a window,
   * a point between head and desired is never past the target. */
  function safeTarget(desired, ranges, seekable, margin) {
    var w = safeWindows(ranges, seekable, margin);
    var best = null;
    for (var i = 0; i < w.length; i++) {
      var t = Math.min(Math.max(desired, w[i].lo), w[i].hi);
      if (best == null || Math.abs(t - desired) < Math.abs(best - desired)) best = t;
    }
    return best;
  }

  function newState() {
    return {
      rateMode: "unknown",      // unknown | works | ignored
      lastRate: 1,
      lastWall: null,
      lastHead: null,
      probe: null,              // { wall0, head0, expectedExtra }
      effRate: null,
      lastSeek: null,           // { wall, from, to, checked }
      lastSeekWall: -1e15,
      noopUntil: -1e15,
      bufferingSince: null,
      lastRecoverWall: -1e15,
      reprobeAt: null,
      probeDiscards: 0,
      lastBufT: null,
      trim: false,              // centring inside the lock band (hysteresis)
      stall: null               // { head0, playTried, nudgeTried, lastWall }
    };
  }

  function resetProbe(s) { s.probe = null; }

  function measure(s, o) {
    var wall = o.wallMs / 1000;
    var playing = o.playerState === "playing";
    // Seek movement check (once, ≥ 0.5 s after the seek).
    if (s.lastSeek && !s.lastSeek.checked && o.wallMs - s.lastSeek.wall >= 500) {
      s.lastSeek.checked = true;
      var dt = (o.wallMs - s.lastSeek.wall) / 1000;
      var natural = s.lastSeek.from + (playing ? dt : 0);
      var landed = Math.abs(o.playheadSec - s.lastSeek.to) <= 0.5 + dt * 1.1;
      var moved = Math.abs(o.playheadSec - natural) >= MIN_SEEK_MOVE_SEC;
      s.lastSeek.moved = moved && landed;
      o._seekCheck = (s.lastSeek.moved ? "moved" : (moved ? "off-target" : "no-move")) + "@" + o.playheadSec.toFixed(2) + "/to" + s.lastSeek.to.toFixed(2);
      if (!s.lastSeek.moved) s.noopUntil = o.wallMs + NOOP_BACKOFF_MS;
    }
    // Rate probe: only across clean PLAYING ticks with no seek in between.
    var clean = playing && s.lastWall != null && s.lastHead != null &&
      s.lastSeekWall < s.lastWall * 1000 && o.wallMs > s.lastWall * 1000;
    if (!clean) {
      resetProbe(s);
    } else {
      var dw = wall - s.lastWall;
      var dh = o.playheadSec - s.lastHead;
      if (o._nearEdge || o.cancelSeen || o._buffered) {
        // Shaka cancelled trickPlay or rebuffered inside this window: not evidence.
        s.probeDiscards++;
        resetProbe(s);
      } else if (dw > 0 && dw < 5 && dh > -0.05 && dh < dw * 2) {
        if (!s.probe) s.probe = { wall0: s.lastWall, head0: s.lastHead, expectedExtra: 0 };
        s.probe.expectedExtra += (s.lastRate - 1) * dw;
        var span = wall - s.probe.wall0;
        var actual = o.playheadSec - s.probe.head0;
        s.effRate = span > 0 ? actual / span : null;
        if (span >= PROBE_SEC) {
          var exp = s.probe.expectedExtra;
          if (Math.abs(exp) >= PROBE_MIN_EXPECTED_SEC) {
            var ratio = (actual - span) / exp;
            if (ratio < RATE_IGNORED_RATIO) { s.rateMode = "ignored"; s.reprobeAt = o.wallMs + REPROBE_MS; }
            else if (ratio >= RATE_WORKS_RATIO) { s.rateMode = "works"; s.reprobeAt = null; }
          }
          s.probe = { wall0: wall, head0: o.playheadSec, expectedExtra: 0 };
        }
      } else {
        resetProbe(s);
      }
    }
    s.lastWall = wall;
    s.lastHead = o.playheadSec;
  }

  function result(s, o, d) {
    d.rateMode = s.rateMode;
    d.room = o._room;
    d.probeDiscards = s.probeDiscards;
    d.effRate = s.effRate;
    d.margin = o._margin;
    d.ahead = o._ahead;
    if (o._seekCheck) d.seekCheck = o._seekCheck;
    if (d.rate == null) d.rate = 1;
    s.lastRate = d.rate;
    if (d.play) s.lastSeekWall = o.wallMs;
    if (typeof d.seek === "number") {
      s.lastSeek = { wall: o.wallMs, from: o.playheadSec, to: d.seek, checked: false };
      s.lastSeekWall = o.wallMs;
      resetProbe(s);
    }
    return d;
  }

  /* obs: { wallMs, playheadSec, frameUnix, utcNow, houseLeadSec, deviceDelaySec,
   *        buffered:[{start,end}], seekable:{start,end}|null, playerState,
   *        rebufferingGoalSec, paused, cancelSeen, shakaSeekEnd,
 *        shakaBuffering, bufferingTimeSec } */
  function stepLegacy(s, obs) {
    var o = Object.assign({}, obs);
    o.playerState = String(o.playerState || "playing").toLowerCase();
    var ranges = cleanRanges(o.buffered);
    var head = o.playheadSec;
    o._margin = EDGE_MARGIN_SEC;
    o._ahead = isFinite(head) ? bufferAhead(head, ranges) : 0;

    if (!(head >= 1)) return result(s, o, { action: "starting", error: 0 });
    if (o.frameUnix == null || !isFinite(o.frameUnix)) return result(s, o, { action: "no-pdt", error: 0 });
    if (o.utcNow == null || !isFinite(o.utcNow)) return result(s, o, { action: "no-clock", error: 0 });
    if (!(o.houseLeadSec > 0)) return result(s, o, { action: "no-lead", error: 0 });
    var err = errorSec(o.frameUnix, o.utcNow, o.houseLeadSec, o.deviceDelaySec);
    if (!isFinite(err)) return result(s, o, { action: "no-clock", error: 0 });
    var sk = o.seekable;
    var skOk = sk && isFinite(sk.start) && isFinite(sk.end) && sk.end > sk.start;
    // room = seconds from the world-clock target to Shaka's playable end.
    // Room and Shaka's cancel zone are measured on Shaka's own seekRange end.
    var shEnd = isFinite(o.shakaSeekEnd) ? o.shakaSeekEnd : (skOk ? sk.end : null);
    o._room = shEnd != null ? shEnd - (head - err) : null;
    o._shEnd = shEnd;
    // Shaka's cancel condition holding right now (it would cancel any rate > 1).
    o._nearEdge = shEnd != null && Math.floor(head) >= Math.floor(shEnd);
    o._buffered = o.shakaBuffering === true ||
      (isFinite(o.bufferingTimeSec) && s.lastBufT != null && o.bufferingTimeSec > s.lastBufT + 0.01);
    if (isFinite(o.bufferingTimeSec)) s.lastBufT = o.bufferingTimeSec;

    measure(s, o);
    if (s.rateMode === "ignored" && s.reprobeAt != null && o.wallMs >= s.reprobeAt) {
      s.rateMode = "unknown"; s.reprobeAt = null; resetProbe(s);
    }

    if (o.playerState === "buffering") {
      if (s.bufferingSince == null) s.bufferingSince = o.wallMs;
      var stuck = (o.wallMs - s.bufferingSince) / 1000;
      var rg = (o.rebufferingGoalSec > 0 ? o.rebufferingGoalSec : 2);
      var enough = o._ahead >= rg;
      if (!s.stall || Math.abs(head - s.stall.head0) >= MIN_SEEK_MOVE_SEC) {
        s.stall = { head0: head, playTried: false, nudgeTried: false, lastWall: -1e15 };
      }
      var st = s.stall;
      if (stuck < STALL_RECOVER_SEC) {
        return result(s, o, { action: "buffering", error: err,
          why: "waiting " + stuck.toFixed(1) + "/" + STALL_RECOVER_SEC.toFixed(1) + "s ahead " + o._ahead.toFixed(2) + (enough ? ">=" : "<") + "goal " + rg.toFixed(2) });
      }
      // pp28clock8: playhead parked in a small hole just before buffered
      // media (Dec 5 15:32 ET: Theator at 3.816 with 3.93-8.93 buffered, paused
      // by CAF while buffering, for 8 min). Shaka jumps gaps <= smallGapLimit
      // (0.5 s) but never while paused (gap_jumping_controller.js: "Don't gap
      // jump while paused"), and CAF keeps the element paused until media is
      // buffered at the playhead, so nothing moves. Jump the hole as Shaka
      // would (gap end + jumpSize-like pad), only forward across the gap.
      if (!rangeAt(head, ranges) && o.wallMs - s.lastRecoverWall >= RECOVER_EVERY_MS) {
        var gapTo = gapJumpTarget(head, ranges, o.seekable);
        if (gapTo != null) {
          s.lastRecoverWall = o.wallMs;
          s.stall.head0 = gapTo;
          return result(s, o, { action: "gap-jump", error: err, seek: gapTo,
            why: "stuck " + stuck.toFixed(1) + "s in a " + (gapTo - GAP_JUMP_PAD_SEC - head).toFixed(2) + "s hole before buffered media (paused=" + (o.paused == null ? "?" : o.paused) + ")" });
        }
      }
      if (enough) {
        // Not a buffer shortage: the element is not consuming what it has.
        if (st.playTried && st.nudgeTried && o.wallMs - st.lastWall >= STALL_REARM_MS) {
          st.playTried = false; st.nudgeTried = false;
        }
        if (o.paused === true && !st.playTried) {
          st.playTried = true; st.lastWall = o.wallMs;
          return result(s, o, { action: "recover-play", error: err, play: true,
            why: "paused " + stuck.toFixed(1) + "s with " + o._ahead.toFixed(2) + "s ahead" });
        }
        if (!st.nudgeTried) {
          st.nudgeTried = true; st.lastWall = o.wallMs;
          var nudge = head + NUDGE_SEC;
          var r = rangeAt(head, ranges);
          var desiredN = head - err;
          var nudgeOk = r && nudge <= r.end - STARVE_SEC && (!skOk || nudge <= sk.end - EDGE_MARGIN_SEC) && nudge <= desiredN;
          if (nudgeOk) {
            st.head0 = nudge; // our own move is not progress
            return result(s, o, { action: "recover-nudge", error: err, seek: nudge,
              why: "stuck " + stuck.toFixed(1) + "s with " + o._ahead.toFixed(2) + "s ahead (paused=" + (o.paused == null ? "?" : o.paused) + ")" });
          }
          return result(s, o, { action: "stalled", error: err,
            why: "nudge +" + NUDGE_SEC + "s not safe (past target, buffer end or seekable end)" });
        }
        return result(s, o, { action: "stalled", error: err,
          why: "play=" + (st.playTried ? "tried" : "n/a") + " nudge=tried; retry in " + Math.max(0, (STALL_REARM_MS - (o.wallMs - st.lastWall)) / 1000).toFixed(0) + "s; ahead " + o._ahead.toFixed(2) + ">=goal " + rg.toFixed(2) });
      }
      if (o.wallMs - s.lastRecoverWall >= RECOVER_EVERY_MS) {
        s.lastRecoverWall = o.wallMs;
        var rm = Math.max(EDGE_MARGIN_SEC, rg + 0.25);
        var back = safeTarget(head, ranges, o.seekable, rm);
        if (back != null && Math.abs(back - head) >= MIN_SEEK_MOVE_SEC && back < head) {
          s.stall.head0 = back;
          return result(s, o, { action: "recover", error: err, seek: back, why: "buffering " + stuck.toFixed(1) + "s, only " + o._ahead.toFixed(2) + "s ahead < goal " + rg.toFixed(2) });
        }
        return result(s, o, { action: "stalled", error: err, why: "only " + o._ahead.toFixed(2) + "s ahead and no earlier buffered point with " + rm.toFixed(2) + "s ahead" });
      }
      return result(s, o, { action: "buffering", error: err, why: "short buffer " + o._ahead.toFixed(2) + "s; next recover check in " + ((RECOVER_EVERY_MS - (o.wallMs - s.lastRecoverWall)) / 1000).toFixed(0) + "s" });
    }
    s.bufferingSince = null;
    s.stall = null;

    if (Math.abs(err) < HOLD_SEC) {
      // Locked. pp28clock5 stopped here at rate 1, so a screen closing from
      // behind parked at −250..−230 ms. Keep steering toward 0 (action stays
      // "hold", so "locked" still means |err| < 250 ms).
      var aErr = Math.abs(err);
      if (aErr >= TRIM_ON_SEC) s.trim = true;
      else if (aErr < TRIM_OFF_SEC) s.trim = false;
      if (!s.trim || s.rateMode === "ignored") return result(s, o, { action: "hold", error: err });
      var tr = trimRate(err);
      if (tr > 1) {
        var tA = starveSafeRate(o._ahead, tr);
        var tB = tA == null ? null : cancelSafeRate(head, shEnd, tA);
        if (tB == null) return result(s, o, { action: "hold", error: err, why: "centre: speed-up not safe (ahead " + o._ahead.toFixed(2) + "s)" });
        tr = tB;
      }
      return result(s, o, { action: "hold", error: err, rate: tr, why: "centre" });
    }
    s.trim = true;

    if (o.wallMs - s.lastSeekWall < SEEK_COOLDOWN_MS) {
      return result(s, o, { action: "cooldown", error: err });
    }

    if (s.rateMode !== "ignored" && Math.abs(err) <= RATE_BAND_SEC) {
      if (err < 0) {
        var want0 = catchUpRate(err);
        var want = starveSafeRate(o._ahead, want0);
        if (want == null) {
          return result(s, o, { action: "edge-limited", error: err, why: "only " + o._ahead.toFixed(2) + "s buffered ahead" });
        }
        var safe = cancelSafeRate(head, shEnd, want);
        if (safe == null) {
          return result(s, o, { action: "edge-limited", error: err, why: "Shaka would cancel >1x: end " + shEnd.toFixed(2) + " − head " + head.toFixed(2) + " = " + (shEnd - head).toFixed(2) + "s < 1s floor gap" });
        }
        if (safe < want - 1e-6) {
          return result(s, o, { action: "rate", error: err, rate: safe, why: "capped " + want.toFixed(3) + "→" + safe.toFixed(3) + " to keep ≥1s to Shaka end " + shEnd.toFixed(2) });
        }
        if (want < want0 - 1e-6) {
          return result(s, o, { action: "rate", error: err, rate: want, why: "capped " + want0.toFixed(3) + "→" + want.toFixed(3) + " to keep " + KEEP_AHEAD_SEC + "s buffered" });
        }
        return result(s, o, { action: "rate", error: err, rate: want });
      }
      return result(s, o, { action: "rate", error: err, rate: catchUpRate(err) });
    }

    if (o.wallMs < s.noopUntil) {
      return result(s, o, { action: "seek-noop", error: err });
    }
    var desired = Math.max(0, head - err);
    var t = safeTarget(desired, ranges, o.seekable, EDGE_MARGIN_SEC);
    // Must move toward the target and never past it.
    if (t != null && Math.abs(t - head) > Math.abs(desired - head)) t = null;
    if (t == null || Math.abs(t - head) < MIN_SEEK_MOVE_SEC || (t - head) * (desired - head) <= 0) {
      return result(s, o, { action: err < 0 ? "edge-limited" : "unbuffered", error: err,
        why: t == null ? "no safe buffered point" : "safe point does not move toward target" });
    }
    return result(s, o, { action: "seek", error: err, seek: t, why: Math.abs(t - desired) > 0.01 ? "clamped-to-buffer" : "in-buffer" });
  }

  /* ---------------------------------------------------------------------
   * pp29 lock: explicit state machine (REBUILD-PLAN §E, Kevin D7 yes).
   *
   * The old controller (stepLegacy below) steered speed every second:
   * 1.08x catch-up, then 0.4 %+ "centring" trims inside ±250 ms. On Cast
   * that is audible warble: Chromium's audio renderer time-stretches with
   * WSOLA for any rate != 1, and rates within 0.5 % of 1.0 are snapped
   * (PlaybackRateShifter kPlaybackRateEpsilon 0.005), so small trims
   * toggled stretch on/off. Tonight's logs: Theator req 1.039–1.08 for
   * minutes after every hole.
   *
   * New rules:
   *  ACQUIRE   first valid playing ticks, element muted. |err| <= 25 ms → HOLD,
   *            else JUMP.
   *  JUMP      one fade-seek straight to the target (head − err + seekLag),
   *            only to a buffered, seekable point; volume 0 during it; then
   *            SETTLE (3 s) and re-measure. seekLag learns how late a seek lands.
   *  HOLD      rate exactly 1.000. No steering inside ±25 ms (median of 5).
   *  TRIM      median error > 25 ms for 10 ticks, at most one per minute:
   *            rate 1 ± 1 % for |err|/1 % seconds (≤ 10 s), then HOLD.
   *  REACQUIRE |err| > 120 ms for 3 ticks, a PDT discontinuity, or the end of
   *            a rebuffer with |err| > 25 ms → JUMP (with fade).
   *  STARVED   player buffering: legacy stall recovery (gap-jump, play,
   *            nudge, step back); afterwards REACQUIRE.
   * Decision adds: state, vol (0|1 element volume target), fade (true on a
   * seek that must be faded), medErr. */
  /* pp29e: a device whose muted jumps landed off target (Theator: ~0.3–0.65 s
   * platform pause after every seek) will spoil audible jumps the same way;
   * once audible, start it in trim-only mode. */
  function p29Inherit(p, wall) {
    if (p.mutedMiss >= 2 && p.disturbedRun < 2) { p.disturbedRun = 2; p.disturbedAt = wall; }
  }
  var P29 = {
    DEADBAND_SEC: 0.025,
    JUMP_SEC: 0.120,
    JUMP_TICKS: 3,
    TRIM_TICKS: 10,
    TRIM_RATE: 0.01,
    TRIM_MAX_SEC: 10,
    TRIM_EVERY_MS: 20000,
    TRIM_DONE_SEC: 0.006,
    SETTLE_MS: 3000,
    MED_N: 5,
    MAX_JUMPS: 4,
    MAX_MUTED_JUMPS: 6,
    // pp29e: stay muted until on target (|median| <= 40 ms); fail open 25 s.
    UNMUTE_SEC: 0.040,
    UNMUTE_FAILOPEN_MS: 25000,
    // ...but not while a muted catch-up is still closing the gap (hard cap).
    UNMUTE_HARD_MS: 45000,
    // Muted catch-up rate: nobody hears it, so close the gap fast.
    MUTED_TRIM_RATE: 0.08,
    MUTED_TRIM_MAX_SEC: 15,
    BIG_TRIM_SEC: 0.300,
    BIG_TRIM_RATE: 0.03,
    BIG_TRIM_MAX_SEC: 15,
    BIG_TRIM_GAP_MS: 5000,
    BIG_TRIM_TICKS: 3,
    STUCK_RESTART_MS: 10000,
    STUCK_RELOAD_MS: 30000,
    LEARN_MISS_MAX: 1.0,
    JUMP_WINDOW_MS: 60000,
    JUMP_BACKOFF_MS: 20000,
    SEEK_LAG_INIT: 0.10,
    SEEK_LAG_MAX: 1.0,
    DISC_SEC: 0.10,
    // pp36 (Living Room TV Dec 8 19:12:32): a "rate ignored" verdict made
    // while the TV was dropping frames / stalling stuck forever, and with the
    // muted jump budget used, errors under 1 s were never corrected (held
    // -198 ms / -383 ms for 25-40 s). A verdict needs two clean failed checks,
    // expires after a minute, and a stuck muted screen gets jumps back.
    RATE_DEAD_STRIKES: 2,
    RATE_DEAD_RETRY_MS: 60000,
    // pp38 (JMGO Dec 8 21:46-21:50: 26 jumps in 4 min, every seek rebuffered
    // and landed ~1.1 s late again, so it never converged): once two seeks on
    // this device caused a rebuffer / stall, stop seeking at any error size
    // and close the gap with the muted rate catch-up. Expires after 5 min.
    SEEK_SPOILS: 2,
    SEEK_SPOIL_MS: 6000,
    SEEK_BAD_MS: 300000,
    // Seeks off and >= 2 s off for 30 s with no progress: one re-LOAD (not a seek).
    SEEK_BAD_RELOAD_SEC: 2.0
  };

  /* pp38 SEEK SPOILS: a seek followed (within 6 s) by a rebuffer or a
   * playhead stall counts once; two in a row turn seeks off for 5 min. */
  function p38SeekSpoiled(p, wall) {
    var j = p.lastJump;
    if (!j || j.spoilCounted || wall - j.wall > P29.SEEK_SPOIL_MS) return;
    j.spoilCounted = true;
    p.seekSpoils++;
    if (p.seekSpoils >= P29.SEEK_SPOILS && !p.seekBad) { p.seekBad = true; p.seekBadAt = wall; p.sbRef = null; p.sbSince = null; }
  }

  function median(a) {
    if (!a.length) return null;
    var b = a.slice().sort(function (x, y) { return x - y; });
    var m = b.length >> 1;
    return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2;
  }

  function p29Fields(s) {
    if (s.p29) return s.p29;
    s.p29 = {
      state: "ACQUIRE", since: null, errs: [], bigTicks: 0, offTicks: 0,
      lastTrimEnd: -1e15, trim: null, jumps: [], jumpBackoffUntil: -1e15,
      settleUntil: -1e15, lastJump: null, seekLag: P29.SEEK_LAG_INIT,
      pdtOff: null, wasStarved: false, playingTicks: 0, unmuted: false,
      mutedJumps: 0, mutedMiss: 0, rateDead: false, rateDeadAt: -1e15, rateStrikes: 0, lastMutedJumpWall: -1e15, backoffSet: false, lastTick: null, disturbedRun: 0, disturbedAt: -1e15,
      firstPlayWall: null, stuckSince: null, restartTried: false, reloadAsked: false,
      seekSpoils: 0, seekBad: false, seekBadAt: -1e15, sbRef: null, sbSince: null
    };
    return s.p29;
  }

  function p29Go(p, state, wall) { if (p.state !== state) { p.state = state; p.since = wall; } }

  function p29Result(s, o, p, d) {
    // Fail open: never leave a screen silent because the lock cannot run
    // (no clock / no PDT / no lead) for 12 s after the first tick.
    if (p.firstWall == null) p.firstWall = o.wallMs;
    if (!p.unmuted && o.wallMs - p.firstWall > 12000 && p.state === "ACQUIRE") { p.unmuted = true; d.why = (d.why ? d.why + "; " : "") + "fail-open unmute"; }
    // pp29e (Kevin t277u: JMGO "slow and glitchy" = audible 3 % trims after
    // the pp29d 6 s unmute cap opened at -300..-500 ms): a screen stays muted
    // until it is on target; fail open after 25 s so it is never silent forever.
    if (!p.unmuted && p.firstPlayWall != null && o.wallMs - p.firstPlayWall >= P29.UNMUTE_FAILOPEN_MS &&
        (!(p.trim && p.trim.muted) || o.wallMs - p.firstPlayWall >= P29.UNMUTE_HARD_MS)) { p.unmuted = true; p29Inherit(p, o.wallMs); if (p.trim && p.trim.muted) { p.trim = null; p.lastTrimEnd = o.wallMs; d.rate = 1; if (d.action === "trim") d.action = "hold"; } d.why = (d.why ? d.why + "; " : "") + "fail-open unmute 25 s"; }
    d.lock = p.state;
    d.vol = p.unmuted ? 1 : 0;
    d.seekLag = p.seekLag;
    d.medErr = median(p.errs);
    return result(s, o, d);
  }

  function stepPp29(s, obs) {
    var o = Object.assign({}, obs);
    o.playerState = String(o.playerState || "playing").toLowerCase();
    var p = p29Fields(s);
    var ranges = cleanRanges(o.buffered);
    var head = o.playheadSec;
    var wall = o.wallMs;
    o._margin = EDGE_MARGIN_SEC;
    o._ahead = isFinite(head) ? bufferAhead(head, ranges) : 0;

    if (!(head >= 1)) return p29Result(s, o, p, { action: "starting", error: 0 });
    if (o.frameUnix == null || !isFinite(o.frameUnix)) return p29Result(s, o, p, { action: "no-pdt", error: 0 });
    if (o.utcNow == null || !isFinite(o.utcNow)) return p29Result(s, o, p, { action: "no-clock", error: 0 });
    if (!(o.houseLeadSec > 0)) return p29Result(s, o, p, { action: "no-lead", error: 0 });
    var err = errorSec(o.frameUnix, o.utcNow, o.houseLeadSec, o.deviceDelaySec);
    if (!isFinite(err)) return p29Result(s, o, p, { action: "no-clock", error: 0 });
    if (p.firstPlayWall == null && o.playerState !== "buffering") p.firstPlayWall = wall;
    var sk = o.seekable;
    var skOk = sk && isFinite(sk.start) && isFinite(sk.end) && sk.end > sk.start;
    var shEnd = isFinite(o.shakaSeekEnd) ? o.shakaSeekEnd : (skOk ? sk.end : null);
    o._room = shEnd != null ? shEnd - (head - err) : null;

    // Timeline discontinuity: PDT − media time moved (not by our seek: a
    // seek moves both together). Per-segment PDT makes holes visible here.
    var pdtOff = o.frameUnix - head;
    var disc = false;
    if (p.pdtOff != null && Math.abs(pdtOff - p.pdtOff) > P29.DISC_SEC) disc = true;
    p.pdtOff = pdtOff;

    // --- STARVED: reuse the proven stall recovery.
    if (o.playerState === "buffering") {
      p.wasStarved = true;
      if (p.lastJump && !p.lastJump.learned) p.lastJump.starved = true;
      p38SeekSpoiled(p, wall);
      p.errs = []; p.bigTicks = 0; p.offTicks = 0;
      if (p.trim) { p.trim = null; p.lastTrimEnd = wall; }
      p29Go(p, "STARVED", wall);
      var leg = stepLegacy(s, obs);
      // pp29: no step-back "recover" seek on a short buffer. During a Wi-Fi
      // stall the data is simply late (Shaka keeps fetching, retries in ~2 s);
      // replaying older media only adds a second, larger error to undo.
      // gap-jump / play / nudge (real stuck states with media buffered) stay.
      if (leg.action === "recover") {
        delete leg.seek;
        leg.action = "buffering";
        leg.why = "waiting for data (pp29: no step-back recover); " + (leg.why || "");
      }
      leg.lock = p.state; leg.vol = p.unmuted ? 1 : 0; leg.seekLag = p.seekLag;
      leg.rate = 1; s.lastRate = 1;
      return leg;
    }
    s.bufferingSince = null;
    s.stall = null;

    // pp29b: a jump whose settle window saw the playhead stall (Theator's
    // uncommanded pause after a seek, a short rebuffer) says nothing about
    // seek latency: do not learn from it.
    // pp29d: the first tick after the seek holds the seek latency itself
    // (JMGO pauses ~0.6 s) — that is what seekLag must learn, not a stall.
    if (p.lastTick && p.lastJump && !p.lastJump.learned && wall > p.lastTick.wall && wall - p.lastJump.wall > 1500) {
      var dWall = (wall - p.lastTick.wall) / 1000, dHead = head - p.lastTick.head;
      if (dWall > 0.5 && dWall < 3 && dHead < 0.8 * dWall - 0.05) { p.lastJump.starved = true; p38SeekSpoiled(p, wall); }
    }
    p.lastTick = { wall: wall, head: head };

    // Learn seek lag once the settle window after a jump ends.
    if (p.lastJump && !p.lastJump.learned && wall >= p.settleUntil) {
      p.lastJump.learned = true;
      // err after a jump that aimed at 0: negative = landed behind.
      // A clamped jump aimed (t − desired) away from 0 on purpose.
      var miss = (p.lastJump.clampOff || 0) - err;
      // pp38: a clean full landing on target clears the seek-spoil count.
      if (!p.lastJump.starved && !p.lastJump.partial && Math.abs(err) <= P29.JUMP_SEC) p.seekSpoils = 0;
      if (p.lastJump.audible) {
        // pp29d: an audible jump that still misses by > 120 ms after the
        // settle window (lag above the cap, or a hidden stall) is spoiled too.
        var spoiled = p.lastJump.starved || (p.lastJump.partial ? Math.abs(err) >= Math.abs(p.lastJump.err) - 0.05 : Math.abs(err) > P29.JUMP_SEC);
        if (spoiled) { p.disturbedRun++; p.disturbedAt = wall; } else if (!p.lastJump.partial) p.disturbedRun = 0;
      } else if (!p.lastJump.partial && Math.abs(err) > P29.JUMP_SEC) {
        // pp29e: a muted jump that still misses by > 120 ms (JMGO: seek pause,
        // then a rebuffer because only ~2 s is buffered ahead). Two of those →
        // the muted catch-up rate closes it instead of more jumps.
        p.mutedMiss++;
      }
      // Only a clean landing teaches the lag: a rebuffer during the settle
      // window is network, not seek latency. One step moves it ≤ 150 ms.
      // pp29d: a partial jump that did not shrink the error is not repeated.
      if (p.lastJump.partial && Math.abs(err) >= Math.abs(p.lastJump.err) - 0.05) p.partialBad = true;
      if (!p.lastJump.starved && Math.abs(miss) < P29.LEARN_MISS_MAX) {
        p.seekLag = clampNum(p.seekLag + clampNum(0.8 * miss, -0.15, 0.15), 0, P29.SEEK_LAG_MAX);
      }
    }

    if (wall < p.settleUntil) {
      return p29Result(s, o, p, { action: "settle", error: err, rate: 1,
        why: "after jump, " + ((p.settleUntil - wall) / 1000).toFixed(1) + "s" });
    }

    p.errs.push(err);
    while (p.errs.length > P29.MED_N) p.errs.shift();
    var med = median(p.errs);
    var aErr = Math.abs(err);
    var aMed = Math.abs(med);
    p.bigTicks = aErr > P29.JUMP_SEC ? p.bigTicks + 1 : 0;
    p.offTicks = aMed > P29.DEADBAND_SEC ? p.offTicks + 1 : 0;
    // pp36: a "rate ignored" verdict is retried after a minute (the stall or
    // frame drops it was made in are usually over), and a rebuffer clears it.
    if (p.rateDead && (wall - p.rateDeadAt >= P29.RATE_DEAD_RETRY_MS || p.wasStarved)) { p.rateDead = false; p.rateStrikes = 0; }
    // pp36: rate ignored and the muted jump budget used: nothing else can
    // close the gap, so a fresh muted budget after the jump backoff.
    if (p.rateDead && !p.unmuted && p.mutedJumps >= P29.MAX_MUTED_JUMPS && wall - p.lastMutedJumpWall >= P29.JUMP_BACKOFF_MS) { p.mutedJumps = 0; p.mutedMiss = 0; }

    var wantJump = null;
    if (p.state === "ACQUIRE") {
      p.playingTicks++;
      if (p.playingTicks < 2) return p29Result(s, o, p, { action: "acquire", error: err, rate: 1 });
      if (aMed > P29.DEADBAND_SEC) wantJump = "acquire";
    } else if (p.state === "STARVED") {
      if (aErr > P29.DEADBAND_SEC) wantJump = "after-rebuffer";
    } else if (p.state === "JUMP") {
      // settle ended: back to hold or try again. Once audible, only a
      // >120 ms miss is worth another (faded) jump; smaller is trim work.
      var reBand = p.unmuted ? P29.JUMP_SEC : P29.DEADBAND_SEC;
      if (aMed > reBand && aErr > reBand) wantJump = "re-jump";
    }
    if (!wantJump && disc && aErr > P29.DEADBAND_SEC) wantJump = "discontinuity";
    if (!wantJump && !p.unmuted && p.rateDead && aMed > P29.DEADBAND_SEC && aErr > P29.DEADBAND_SEC) wantJump = "muted, rate ignored";
    if (!wantJump && p.bigTicks >= P29.JUMP_TICKS) wantJump = "drift>" + Math.round(P29.JUMP_SEC * 1000) + "ms";
    // pp29b: two audible jumps in a row spoiled by a playhead stall right
    // after landing (Theator's post-seek platform pause) → stop jumping for
    // errors under 1 s for 5 min; the 1 % trim closes it instead.
    if (p.disturbedRun >= 2 && wall - p.disturbedAt > 300000) p.disturbedRun = 0;
    var trimOnly = false;
    if (wantJump && p.unmuted && p.disturbedRun >= 2 && aErr < 1.0) { trimOnly = wantJump; wantJump = null; }
    // pp29e: muted and within 120 ms: the muted catch-up closes it in a few
    // seconds; a seek here costs a platform pause / rebuffer (Theator 11:11:32).
    if (wantJump && !p.unmuted && !p.rateDead && aErr < P29.JUMP_SEC) { trimOnly = trimOnly || "small muted error"; wantJump = null; }
    // pp38: seeks rebuffer this device -> no seeks at any error size, in
    // normal play as well as acquisition (rate ignored keeps jumps: nothing
    // else can fix it). Muted catch-up / trim below closes the gap.
    if (p.seekBad && wall - p.seekBadAt >= P29.SEEK_BAD_MS) { p.seekBad = false; p.seekSpoils = P29.SEEK_SPOILS - 1; p.sbRef = null; p.sbSince = null; }
    if (p.seekBad && !p.rateDead && aErr >= P29.SEEK_BAD_RELOAD_SEC) {
      if (p.sbRef == null || aErr < p.sbRef - 0.3) { p.sbRef = aErr; p.sbSince = wall; }
      if (wall - p.sbSince >= P29.STUCK_RELOAD_MS && !p.reloadAsked) {
        p.reloadAsked = true; p.sbRef = null; p.sbSince = null;
        if (p.trim) { p.trim = null; p.lastTrimEnd = wall; }
        p29Go(p, "HOLD", wall);
        return p29Result(s, o, p, { action: "reload", error: err, rate: 1,
          why: "seeks rebuffer this device; " + aErr.toFixed(2) + "s off for 30s with no progress; asking the Mac to re-LOAD" });
      }
    } else { p.sbRef = null; p.sbSince = null; }
    if (wantJump && p.seekBad && !p.rateDead) { trimOnly = trimOnly || ("seeks caused rebuffers (" + p.seekSpoils + "x); rate catch-up instead of " + wantJump); wantJump = null; }

    if (wantJump) {
      var d0why = null;
      p.jumps = p.jumps.filter(function (w) { return wall - w < P29.JUMP_WINDOW_MS; });
      // pp29b: a finished backoff starts a fresh jump budget (pp29 re-armed
      // the backoff while the 60 s window still held 4 jumps → 60 s stuck).
      if (p.backoffSet && wall >= p.jumpBackoffUntil) { p.backoffSet = false; p.jumps = []; }
      // Muted acquisition jumps are free (nobody hears them), up to 8.
      // pp29e: the muted jump budget used up hands over to the muted 8 % trim
      // (never unmutes off target).
      if (!p.unmuted && p.mutedJumps >= P29.MAX_MUTED_JUMPS && aErr < 1.0) { trimOnly = trimOnly || "muted jump budget used"; wantJump = null; }
      if (wantJump && !p.unmuted && !p.rateDead && p.mutedMiss >= 2 && aErr < 1.5) { trimOnly = trimOnly || "muted jumps land off target"; wantJump = null; }
      if (wantJump && !p.unmuted && !p.rateDead && p.trim && p.trim.muted && aErr < 1.5) { trimOnly = trimOnly || "muted catch-up running"; wantJump = null; }
      if (wantJump && p.unmuted && (wall < p.jumpBackoffUntil || p.jumps.length >= P29.MAX_JUMPS)) {
        if (!p.backoffSet) { p.backoffSet = true; p.jumpBackoffUntil = wall + P29.JUMP_BACKOFF_MS; }
        // pp38: the backoff pauses jumps only; rate correction keeps working
        // (was: hold at 1.000 for 20 s while ~1 s off, trim cancelled).
        trimOnly = trimOnly || (wantJump + ": " + p.jumps.length + " jumps in 60s; jumps paused until +" + Math.max(0, (p.jumpBackoffUntil - wall) / 1000).toFixed(0) + "s");
        wantJump = null;
      }
      var desired = Math.max(0, head - err + p.seekLag);
      var t = wantJump ? safeTarget(desired, ranges, o.seekable, EDGE_MARGIN_SEC) : null;
      var tol = Math.max(P29.JUMP_SEC, 0.25 * aErr);
      var kind = "full";
      if (wantJump && (t == null || Math.abs(t - desired) > tol)) {
        // pp29d: Basement sat 12 min at -7.85 s (m9.log 09:07-09:19): Shaka
        // only buffers bufferingGoal (lead+delay+1 s) ahead of the playhead,
        // so a target further away than that is never "buffered". Way out:
        // 1) partial jump to the safe buffered edge when it closes > 120 ms;
        // 2) stuck 10 s: seek straight to the target inside the seekable
        //    window (Shaka refills there); 3) stuck 30 s: ask the Mac to re-LOAD.
        if (p.stuckSince == null) p.stuckSince = wall;
        var stuckMs = wall - p.stuckSince;
        var reachEnd = shEnd != null ? shEnd - EDGE_MARGIN_SEC : null;
        var rT = (skOk && reachEnd != null && reachEnd > sk.start) ? Math.min(Math.max(desired, sk.start + 0.5), reachEnd) : null;
        if (!p.partialBad && t != null && Math.abs(t - desired) < aErr - P29.JUMP_SEC && Math.abs(t - head) > P29.JUMP_SEC) {
          kind = "partial";
        } else if (aErr < 1.0) {
          // Small and unreachable: the 1 %/3 % trim closes it (no restart/reload).
          wantJump = null;
          trimOnly = trimOnly || "unreachable target";
        } else if (stuckMs >= P29.STUCK_RESTART_MS && !p.restartTried && rT != null && Math.abs(rT - desired) < aErr - P29.JUMP_SEC) {
          kind = "restart"; t = rT; p.restartTried = true;
        } else if (stuckMs >= P29.STUCK_RELOAD_MS && !p.reloadAsked) {
          p.reloadAsked = true;
          p29Go(p, "HOLD", wall);
          return p29Result(s, o, p, { action: "reload", error: err, rate: 1,
            why: wantJump + ": stuck " + Math.round(stuckMs / 1000) + "s, target " + desired.toFixed(2) + " unreachable; asking the Mac to re-LOAD" });
        } else {
          // pp29e: no unmute here (was: unmute while seconds off target).
          p29Go(p, "HOLD", wall);
          return p29Result(s, o, p, { action: err < 0 ? "edge-limited" : "unbuffered", error: err, rate: 1,
            why: wantJump + ": target " + desired.toFixed(2) + " not in a safe buffered range (" + (t == null ? "none" : t.toFixed(2)) + "); stuck " + Math.round(stuckMs / 1000) + "s" });
        }
      }
    }
    if (wantJump) {
      if (p.trim) { p.trim = null; p.lastTrimEnd = wall; }
      if (p.unmuted) p.jumps.push(wall); else { p.mutedJumps++; p.lastMutedJumpWall = wall; }
      if (kind === "full") { p.stuckSince = null; p.restartTried = false; p.reloadAsked = false; p.partialBad = false; }
      p.lastJump = { wall: wall, err: err, learned: false, clampOff: t - desired, audible: p.unmuted, partial: kind !== "full" };
      p.settleUntil = wall + P29.SETTLE_MS;
      p.errs = []; p.bigTicks = 0; p.offTicks = 0; p.wasStarved = false;
      p29Go(p, "JUMP", wall);
      return p29Result(s, o, p, { action: "jump", error: err, rate: 1, seek: t, fade: p.unmuted,
        why: wantJump + (kind !== "full" ? " (" + kind + ")" : "") + " → " + t.toFixed(3) + " (lag " + Math.round(p.seekLag * 1000) + "ms)", jumpKind: kind });
    }

    // Settled and inside the jump band: play normally.
    p.wasStarved = false;
    if (aErr <= P29.JUMP_SEC) { p.stuckSince = null; p.restartTried = false; p.reloadAsked = false; }
    // pp29e: unmute only on target. Off target while muted → muted 8 % trim.
    var unmuteWhy = null;
    if (!p.unmuted && !p.trim && aErr <= P29.UNMUTE_SEC && aMed <= 2 * P29.UNMUTE_SEC) { p.unmuted = true; p29Inherit(p, wall); unmuteWhy = "on target; unmuted"; }

    if (p.trim) {
      var bigDone = p.trim.big && Math.abs(err) < P29.BIG_TRIM_SEC;
      var done = wall >= p.trim.endWall || Math.abs(err) < P29.TRIM_DONE_SEC ||
        (err > 0) !== (p.trim.err > 0) || bigDone;
      if (done) {
        // A 3 % trim hands over to the normal 1 % rule (10 ticks, no minute wait).
        var wasBig = p.trim.big;
        p.trim = null; p.lastTrimEnd = wasBig && bigDone ? wall - P29.TRIM_EVERY_MS : wall; p.offTicks = 0;
        p29Go(p, "HOLD", wall);
        return p29Result(s, o, p, { action: "hold", error: err, rate: 1, why: "trim done" });
      }
      if (p.trim.muted) {
        // pp29e: a device that ignores (or cancels) the rate never closes the
        // gap — after 3 s with < 30 % of the expected progress, stop trimming
        // and let muted jumps do it (Basement 12:17, harness 17:43:25).
        if (p.trim.chkWall == null) { p.trim.chkWall = wall; p.trim.chkErr = err; p.trim.chkHead = head; }
        else if (wall - p.trim.chkWall >= 3000) {
          var chkDt = (wall - p.trim.chkWall) / 1000;
          // pp36: the playhead fell behind real time (stall, heavy frame
          // drops): says nothing about the rate. Start the window again.
          var stalled = !(head - p.trim.chkHead >= 0.95 * chkDt);
          var moved = Math.abs(p.trim.chkErr) - Math.abs(err);
          var expect = Math.abs(p.trim.rate - 1) * chkDt;
          if (!stalled && moved < 0.3 * expect) {
            p.rateStrikes++;
            if (p.rateStrikes >= P29.RATE_DEAD_STRIKES) {
              p.rateDead = true; p.rateDeadAt = wall; p.rateStrikes = 0; p.trim = null; p.lastTrimEnd = wall; p.offTicks = 0;
              p29Go(p, "HOLD", wall);
              return p29Result(s, o, p, { action: "hold", error: err, rate: 1, why: "muted catch-up made no progress twice (rate ignored); jumps instead for " + Math.round(P29.RATE_DEAD_RETRY_MS / 1000) + "s" });
            }
          } else if (!stalled) p.rateStrikes = 0;
          p.trim.chkWall = wall; p.trim.chkErr = err; p.trim.chkHead = head;
        }
        // pp29e: muted, so re-aim every tick (rate changes are inaudible):
        // close half the remaining error per second, 1–8 %, stop inside 20 ms.
        if (Math.abs(err) <= 0.020) {
          p.trim = null; p.lastTrimEnd = wall - P29.TRIM_EVERY_MS; p.offTicks = 0;
          p29Go(p, "HOLD", wall);
          return p29Result(s, o, p, { action: "hold", error: err, rate: 1, why: "muted catch-up done" });
        }
        var ms2 = clampNum(Math.abs(err) / 2, 0.01, P29.MUTED_TRIM_RATE);
        p.trim.endWall = wall + 2000;
        p.trim.rate = err < 0 ? 1 + ms2 : 1 - ms2;
      }
      var tr = p.trim.rate;
      if (tr > 1) {
        var tA = starveSafeRate(o._ahead, tr);
        var tB = tA == null ? null : cancelSafeRate(head, shEnd, tA);
        if (tB == null || tB < tr - 1e-6) {
          p.trim = null; p.lastTrimEnd = wall;
          p29Go(p, "HOLD", wall);
          return p29Result(s, o, p, { action: "hold", error: err, rate: 1, why: "trim stopped: speed-up not safe (ahead " + o._ahead.toFixed(2) + "s)" });
        }
      }
      return p29Result(s, o, p, { action: "trim", error: err, rate: tr });
    }

    if (!p.unmuted && aMed > P29.DEADBAND_SEC && !p.rateDead) {
      // Close it in ~3 s (1-8 %): small offsets get small rates, so the
      // ~1 s decision tick cannot overshoot past the 25 ms deadband.
      var mstep = clampNum(aMed / 3, 0.01, P29.MUTED_TRIM_RATE);
      var mrate = med < 0 ? 1 + mstep : 1 - mstep;
      if (mrate > 1) {
        var ma = starveSafeRate(o._ahead, mrate);
        var mb = ma == null ? null : cancelSafeRate(head, shEnd, ma);
        mrate = (mb == null || mb < 1.01) ? null : Math.min(mrate, mb);
      }
      if (mrate != null) {
        var mdur = Math.min(P29.MUTED_TRIM_MAX_SEC, aMed / Math.abs(mrate - 1));
        p.trim = { rate: mrate, err: med, endWall: wall + mdur * 1000, muted: true };
        p29Go(p, "TRIM", wall);
        return p29Result(s, o, p, { action: "trim", error: err, rate: mrate,
          why: (trimOnly ? trimOnly + "; " : "") + "muted catch-up: median " + Math.round(med * 1000) + "ms; " + mdur.toFixed(1) + "s at " + mrate.toFixed(3) });
      }
      p29Go(p, "HOLD", wall);
      return p29Result(s, o, p, { action: "hold", error: err, rate: 1, why: "muted, off target " + Math.round(med * 1000) + "ms; speed-up not safe yet" });
    }
    // pp29e: audible and > 300 ms off (a rebuffer mid-party): never fix that
    // audibly at 3 %. Mute (fade) and let the muted path jump / trim it.
    if (p.unmuted && aMed > P29.BIG_TRIM_SEC && p.offTicks >= P29.BIG_TRIM_TICKS) {
      p.unmuted = false; p.firstPlayWall = wall; p.mutedJumps = 0; p.mutedMiss = 0;
      p29Go(p, "HOLD", wall);
      return p29Result(s, o, p, { action: "hold", error: err, rate: 1, why: "audible error " + Math.round(med * 1000) + "ms > 300 ms: muting to correct" });
    }
    // pp29e: the pp29d audible/large 3 % trim is gone: > 300 ms is fixed muted.
    if (p.offTicks >= P29.TRIM_TICKS && wall - p.lastTrimEnd >= P29.TRIM_EVERY_MS && !p.rateDead) {
      var rate = med < 0 ? 1 + P29.TRIM_RATE : 1 - P29.TRIM_RATE;
      if (rate > 1) {
        var sa = starveSafeRate(o._ahead, rate);
        var sb = sa == null ? null : cancelSafeRate(head, shEnd, sa);
        if (sb == null || sb < rate - 1e-6) {
          p29Go(p, "HOLD", wall);
          return p29Result(s, o, p, { action: "hold", error: err, rate: 1, why: "trim wanted, speed-up not safe" });
        }
      }
      var dur = Math.min(P29.TRIM_MAX_SEC, aMed / P29.TRIM_RATE);
      p.trim = { rate: rate, err: med, endWall: wall + dur * 1000 };
      p29Go(p, "TRIM", wall);
      return p29Result(s, o, p, { action: "trim", error: err, rate: rate,
        why: (trimOnly ? "jumps paused by the device (" + trimOnly + "); " : "") + "median " + Math.round(med * 1000) + "ms for " + p.offTicks + " ticks; " + dur.toFixed(1) + "s at " + rate.toFixed(3) });
    }
    p29Go(p, "HOLD", wall);
    return p29Result(s, o, p, unmuteWhy ? { action: "hold", error: err, rate: 1, why: unmuteWhy } : { action: "hold", error: err, rate: 1 });
  }

  function clampNum(x, a, b) { return Math.max(a, Math.min(b, x)); }

  root.CombinedCatchUp = {
    P29: P29,
    stepLegacy: stepLegacy,
    median: median,
    HOLD_SEC: HOLD_SEC,
    MAX_RATE: MAX_RATE,
    MIN_RATE: MIN_RATE,
    RATE_BAND_SEC: RATE_BAND_SEC,
    EDGE_MARGIN_SEC: EDGE_MARGIN_SEC,
    PROBE_SEC: PROBE_SEC,
    STALL_RECOVER_SEC: STALL_RECOVER_SEC,
    SMALL_GAP_SEC: SMALL_GAP_SEC,
    gapJumpTarget: gapJumpTarget,
    EDGE_ROOM_SEC: EDGE_ROOM_SEC,
    LOOKAHEAD_SEC: LOOKAHEAD_SEC,
    cancelSafeRate: cancelSafeRate,
    starveSafeRate: starveSafeRate,
    trimRate: trimRate,
    TRIM_ON_SEC: TRIM_ON_SEC,
    TRIM_OFF_SEC: TRIM_OFF_SEC,
    TRIM_MIN: TRIM_MIN,
    STARVE_HORIZON_SEC: STARVE_HORIZON_SEC,
    KEEP_AHEAD_SEC: KEEP_AHEAD_SEC,
    REPROBE_MS: REPROBE_MS,
    NUDGE_SEC: NUDGE_SEC,
    playableEndDelaySec: playableEndDelaySec,
    playableEnd: playableEnd,
    ROOM_SEC: ROOM_SEC,
    NEWEST_MARGIN_SEC: NEWEST_MARGIN_SEC,
    targetUnix: targetUnix,
    errorSec: errorSec,
    catchUpRate: catchUpRate,
    safeTarget: safeTarget,
    newState: newState,
    step: stepPp29
  };
})(typeof window !== "undefined" ? window : globalThis);

/* PartySync CAF Web Receiver. Clock math matches CastReceiverClock.swift and StreamSampleSync.swift.
 * Version pp9-2026-11-27b: each report names a specific WAV sample and the world-clock
 * instant it leaves the speaker (currentTime − outputLatency, stamped with the synced clock).
 * The Mac hold loop corrects; clock messages with adjust=false do not also seek the player.
 * pp10: the screenAck names this file's version (it used to carry screens.js's) and carries
 * screens.js's diag; a second ack follows 2.5 s later, after the framework's overlay has settled.
 * pp11 (PP-18): the `screen` message may carry `mirror`, drawn by mirror.js in its own muted
 * <video> (#ps-mirror-video) over the live WAV session; `mirrorFrame` feeds its JPEG fallback.
 * The sync loop must only ever touch the CAF media element, never the mirror's video.
 * pp12 (PP-20): touch.js — Spotify "Up next" BrowseContent on touch screens, carousel taps go to the Mac
 * (LOAD with entity partysync:queue:… is dropped), a tap wakes the framework controls over the visuals.
 * pp13: the framework's touch controls and carousel are gone (they paused/replaced the party stream on the
 * Basement Hub, Nov 29). touch.js draws "Up next" itself. While the party WAV plays, PAUSE / SEEK / media STOP /
 * queue skips are refused here (the Mac never sends them for WAV; only LOAD, PLAY, GET_STATUS), and a
 * PAUSED player is resumed at once and reported to the Mac as a `guard` message.
 * pp28caf / pp28caf2: when config.combinedHlsMedia is set, the CAF player is
 * the heard combined music+video stream. Per-device trims (acousticOffsetMs)
 * plus house lead schedule that player from PROGRAM-DATE-TIME; the WAV clock
 * loop must not seek it. A fatal media error reports combinedFallback once so
 * the Mac can return this screen to WAV + muted overlay. With the flag off,
 * behavior matches pp15i.
 * pp28caf2: Shaka's default HLS seek range is 0-width, so a house-clock seek
 * was rejected and the Theator snapped back to the live edge every ~4 s
 * (currentTime 6.069 → 2.282 → 7.933). Open a 15 s availability window, seek
 * through playerManager, and report errorMs / pictureErrorMs / fps / drops.
 * pp28caf5: combined LOAD fully replaces leftover media and the overlay
 * player. Teardown the overlay even before the CAF element exists, and
 * ignore later screen/mirror messages while combined HLS is on.
 * pp28caf7: Shaka liveSync is forced off so only house-clock PDT catch-up
 * moves the playhead; combinedSync reports the observed playbackRate.
 * pp28caf8: sit-behind is house lead + this room's delay (not a fixed 2 s,
 * which sat ahead of the 3.5 s house clock and left only ~1 s of buffer).
 * A clock message can provisionally arm PartySyncHouseClock from t0/t1 so
 * catch-up is not stuck at no-clock until the Mac echoes ntpOffset.
 * pp28caf6: CAF/Shaka does not expose getStartDate() on the official
 * media element, so catch-up was stuck at errorMs=+0.0 / no-pdt. Use
 * Shaka getPlayheadTimeAsDate / getPresentationStartTimeAsDate, and the
 * Mac clock field pdtOriginUnix (PROGRAM-DATE-TIME − mediaStart) as a
 * fallback, then seek the combined stream to the house clock.
 * pp28caf9: catch-up is locked to the Online / UTC clock (device time minus
 * a min-RTT NTP offset). The target frame is UTC now minus house lead minus
 * this room's constant delay. CAF's media element often has empty TimeRanges
 * while Shaka is playing, so catch-up used to report unbuffered and never
 * seek. Seek anyway in that case, and clamp to the buffered window when the
 * target is past the live edge or before the first range.
 * pp28clock: world-clock lock. Ordinary drift is closed by playbackRate
 * (0.95–1.08), not by seeking — the same idea as Shaka liveSync, aimed at
 * UTC now − lead − delay instead of the live edge. A hard seek is only
 * used when |error| > 2 s, the player is PLAYING, and the target is inside
 * the live seekable window. Seeks go through Shaka and the media element,
 * not only playerManager.seek (which often did not move the playhead).
 * Seeking while BUFFERING is refused. A seek that does not move the
 * playhead is not repeated. safeSeekOffset is 0 (Chromecast default is 5 s).
 * availabilityWindowOverride is 30 s. Clock UI on the Mac should treat
 * combinedSync action=hold (|error| < 250 ms) as locked.
 * pp28clock6 (18:39 test): the lock keeps centring inside the 250 ms band
 * (CombinedCatchUp trim; "hold" still means locked). A network-class CAF
 * error (detailedErrorCode 300–399; CAF maps every Shaka NETWORK error on HLS
 * to 310) no longer sends combinedFallback at once: the receiver recovers
 * inside Shaka's live window (seek to the world-clock target clamped to the
 * window, Shaka retryStreaming, play) and only falls back if no new media is
 * buffered within 10 s, or after 3 recover windows in a minute. Shaka's own
 * live default is to retry these errors (player.js
 * defaultStreamingFailureCallback_). Every combinedSync logs request ages
 * (rq= since the last playlist/segment request, open= unanswered count and
 * oldest age) so a fetch silence like 18:37:26 can be told apart from a
 * stalled socket.
 * pp28clock5 (17:42 test): seeks set the media element's currentTime (what
 * Shaka's playhead.js and CAF's own element player do). CAF
 * PlayerManager.seek ignores a seek < 1 s from getCurrentTimeSec() and any
 * seek while one is pending (cast_receiver_framework.js), which killed the
 * 0.71 s in-buffer seek at 17:43:25. Each seek logs seekVia / seekRb (the
 * element's currentTime read straight back) and the next check tick logs
 * seekChk. Shaka isBuffering / stats.bufferingTime feed the rate probe.
 * pp28clock4 (17:13 test): every combinedSync logs CAF / Shaka / element
 * seekable ends, Shaka's availability end, delay, availability offset,
 * newest segment end, max segment duration and which end binds. Shaka's
 * timeline delay is steered each tick (CombinedCatchUp.playableEnd) so its
 * seekRange end sits ROOM_SEC past the world-clock target. The lock obeys
 * Shaka's range (element.seekable mirrors it via MediaSource
 * setLiveSeekableRange, streaming_engine.js); CAF's range is reported only.
 *
 * pp28clock3 (13:01 test): Shaka playable end moved ahead of the target via
 * manifest.defaultPresentationDelay = CombinedCatchUp.playableEndDelaySec
 * (lead + delay − 2.75 s, ≥ 0.75 s); lead, room delays and rebuffering /
 * buffering goals unchanged. Rate mode re-probes. Every combinedSync carries
 * element + Shaka diagnostics (paused, readyState, networkState, error,
 * isBuffering, stats, last segment age). Stalls with enough buffer get one
 * play() or one +0.25 s in-buffer nudge, then back off.
 *
 * pp28clock2 (12:17 test: Theator sought the live edge and starved forever;
 * Basement asked for ~1.08x for 50 s and its error never moved):
 *  - Decision is CombinedCatchUp.step (top of this file), stateful.
 *  - Seeks never go to the live edge: only into buffered media that is also
 *    seekable, >= 1.5 s behind the end of both (1 s segment + Shaka's 0.5 s
 *    starving threshold). One seek method: playerManager.seek (CAF API);
 *    media element currentTime only if that is missing.
 *  - Rate goes through Shaka trickPlay/cancelTrickPlay when Shaka is
 *    reachable (what Shaka liveSync itself uses), else element playbackRate,
 *    and is measured: playhead advance vs requested over 4 s. If ignored,
 *    gaps close with in-buffer seeks instead.
 *  - BUFFERING > 3 s recovers into buffered media with the rebuffering goal
 *    ahead. combinedSync carries rate read-backs and buffer numbers (diag). */

/* pp29 (Dec 6 rebuild, REBUILD-PLAN.md): CombinedCatchUp.step is the pp29
 * state machine (ACQUIRE/JUMP/HOLD/TRIM/STARVED): rate exactly 1.000 inside
 * ±25 ms, rare 1 % trims (≤ 1/min), fade-jumps above 120 ms or after a
 * rebuffer, muted join with fade-in. Frame time is read per segment from the
 * playlist's own PROGRAM-DATE-TIME (frameUnixPerSegment), not first PDT +
 * currentTime, so a hole in the media cannot become a permanent error.
 * Requests retry after ~2 s (connectionTimeout 2000, stallTimeout 1500).
 * The house clock is the Mac's (LAN) clock, validated against this device's
 * own UTC; if it disagrees by > 2 s or goes silent for 120 s, the device
 * clock is used and reported (clockSrc). */
(function () {
  const NAMESPACE = "urn:x-cast:com.partysync.sync";
  const VERSION = "pp64f4-2026-12-10";
  const DEADBAND = 0.025;
  const SEEK_THRESHOLD = 0.150;
  const MIN_RATE = 0.97;
  const MAX_RATE = 1.03;
  const RATE_PER_SEC = 0.03 / 0.150;
  const PLAYOUT_MS = 400;

  const context = cast.framework.CastReceiverContext.getInstance();
  const playerManager = context.getPlayerManager();

  const playbackConfig = Object.assign(new cast.framework.PlaybackConfig(), {
    autoPauseDuration: 0.3,
    autoResumeDuration: 0.5,
    autoResumeNumberOfSegments: 1,
  });

  let acousticOffsetSec = 0;
  let combinedHlsMedia = false;
  let houseLeadSecCfg = 0;
  let mutedStartCfg = true;
  let pdtOriginUnix = null;
  let combinedFallbackSent = false;
  let deviceName = "";
  let ntpOffset = null;
  let ntpBestRtt = null;
  let ntpRtt = null;
  let ntpLastMsgMs = null;
  const CLOCK_STALE_MS = 120000;
  let lastSeq = 0;
  let lastMediaAtT0 = 0;
  let lastT0 = 0;
  let lastSenderId;
  let streamId = null;
  let audioCtx;

  function nowUnix() {
    return Date.now() / 1000;
  }

  // Shared house clock for overlay picture (mirror.js / urlvideo.js).
  // unixNow is Mac/house NTP time: device unix minus the measured offset.
  // pp29e4: once an offset is measured it is ALWAYS applied. The old rule fell
  // back to the device's own clock when |offset| > 2 s ("device(disagree)"),
  // but a device whose own UTC is wrong (a Bravia ~5 s behind) then locked
  // perfectly to its wrong clock and played ~5 s late. The Mac's clock is the
  // NTP-disciplined one (OnlineClock), so the offset is the truth. A stale
  // offset (no clock message for 120 s) keeps the last value; the label only
  // says so. Labels: "none" (not measured yet) | "mac" | "mac(stale)".
  function houseClockSrc() {
    if (ntpOffset == null) return "none";
    if (ntpLastMsgMs != null && Date.now() - ntpLastMsgMs > CLOCK_STALE_MS) return "mac(stale)";
    return "mac";
  }
  window.PartySyncHouseClock = {
    ready: function () { return ntpOffset != null; },
    // pp29e4: device clock minus the measured offset, whatever its size or age.
    unixNow: function () { return ntpOffset == null ? nowUnix() : nowUnix() - ntpOffset; },
    src: houseClockSrc,
    // device clock minus Mac clock, seconds (null until measured); for diagnostics.
    offsetSec: function () { return ntpOffset; }
  };

  function videoEl() {
    // Official CAF media element. querySelector does not pierce the
    // framework's shadow tree, so catch-up never saw the player and
    // never reported lock numbers.
    try {
      if (playerManager && typeof playerManager.getMediaElement === "function") {
        var el = playerManager.getMediaElement();
        if (el) return el;
      }
    } catch (e) {}
    return document.querySelector("video:not(#ps-mirror-video):not(#ps-url-video)");
  }

  function playheadSec() {
    const v = videoEl();
    if (v && isFinite(v.currentTime)) return v.currentTime;
    try {
      const t = playerManager.getCurrentTimeSec();
      if (typeof t === "number" && isFinite(t)) return t;
    } catch (e) {}
    return 0;
  }

  function setRate(rate) {
    const r = Math.max(MIN_RATE, Math.min(MAX_RATE, rate));
    const v = videoEl();
    if (v) v.playbackRate = r;
    return r;
  }

  function seekTo(t) {
    const v = videoEl();
    nlOwnSeek = "wav";
    try { if (v) v.currentTime = Math.max(0, t); } finally { nlOwnSeek = null; }
  }

  function clamp(x, a, b) {
    return Math.min(b, Math.max(a, x));
  }

  function ntpOffsetSec(t0, t1, t2, t3) {
    return ((t1 - t0) + (t2 - t3)) / 2;
  }

  function targetMediaSec(mediaTimeAtT0, t0Mac, nowMac, acoustic) {
    const elapsed = Math.max(0, nowMac - t0Mac);
    return mediaTimeAtT0 + elapsed - Math.max(0, acoustic);
  }

  function correction(playhead, target) {
    const err = playhead - target;
    if (!isFinite(err)) return { action: "hold", rate: 1, error: 0 };
    if (Math.abs(err) < DEADBAND) return { action: "hold", rate: 1, error: err };
    if (Math.abs(err) >= SEEK_THRESHOLD) {
      return { action: "seek", rate: 1, seek: Math.max(0, target), error: err };
    }
    const delta = clamp(err * RATE_PER_SEC, -0.03, 0.03);
    return { action: "rate", rate: clamp(1 - delta, MIN_RATE, MAX_RATE), error: err };
  }

  function recordStream(msg) {
    if (msg.streamId != null && isFinite(Number(msg.streamId))) {
      streamId = Number(msg.streamId);
    }
  }

  function sendPong(senderId, t0, t1, t2, extra) {
    const body = Object.assign({
      type: "pong",
      seq: lastSeq,
      t0: t0,
      t1: t1,
      t2: t2,
      playhead: playheadSec(),
      deviceName: deviceName,
    }, extra || {});
    context.sendCustomMessage(NAMESPACE, senderId, body);
  }

  function noteClock(msg, senderId) {
    const t1 = nowUnix();
    const t0 = Number(msg.t0);
    if (!isFinite(t0)) return;
    lastSeq = Number(msg.seq) || 0;
    ntpLastMsgMs = Date.now();
    recordStream(msg);
    // Prefer a min-RTT filtered echo from the Mac (OnlineClock / ReceiverNtpFilter).
    // A fat sample must not overwrite a tighter one. Provisional t1-t0 only
    // arms the clock until the first good echo.
    if (typeof msg.ntpOffset === "number" && isFinite(msg.ntpOffset) && msg.ntpAged === true) {
      // pp29 Mac filter ages its best sample (DVB-CSS style dispersion), so
      // its current pick is always the one to use.
      ntpOffset = msg.ntpOffset;
      if (typeof msg.ntpRtt === "number" && isFinite(msg.ntpRtt)) ntpBestRtt = msg.ntpRtt;
    } else if (typeof msg.ntpOffset === "number" && isFinite(msg.ntpOffset)) {
      var echoRtt = (typeof msg.ntpRtt === "number" && isFinite(msg.ntpRtt)) ? msg.ntpRtt : null;
      if (ntpBestRtt == null || (echoRtt != null && echoRtt < ntpBestRtt)) {
        ntpOffset = msg.ntpOffset;
        if (echoRtt != null) ntpBestRtt = echoRtt;
      } else if (ntpOffset == null) {
        ntpOffset = msg.ntpOffset;
      }
    } else if (ntpOffset == null && isFinite(t0)) {
      ntpOffset = t1 - t0;
    }
    const t2 = nowUnix();
    // Leave a true zero / wall-clock default out of it — only a measured
    // or provisional t0/t1 offset marks the house clock ready.
    sendPong(senderId, t0, t1, t2, { ntpReady: ntpOffset != null, combinedHls: combinedHlsMedia });
    const mediaTime = Number(msg.mediaTime);
    // Store before the combined early return — adjust=false skips WAV seek
    // but the origin is what catchUpCombined uses for real errorMs.
    if (typeof msg.pdtOriginUnix === "number" && isFinite(msg.pdtOriginUnix) && msg.pdtOriginUnix > 1e9) {
      pdtOriginUnix = msg.pdtOriginUnix;
    }
    // Combined HLS is scheduled from PROGRAM-DATE-TIME + this room's trim.
    // A WAV mediaTime would yank the CAF playhead off the house clock.
    if (combinedHlsMedia || msg.adjust === false || !isFinite(mediaTime)) return;
    lastMediaAtT0 = mediaTime;
    lastT0 = t0;
    const nowMac = t1 - (ntpOffset || 0);
    const target = targetMediaSec(mediaTime, t0, nowMac, acousticOffsetSec);
    const head = playheadSec();
    const corr = correction(head, target);
    let rate = 1;
    if (corr.action === "seek") {
      seekTo(corr.seek);
      rate = setRate(1);
    } else if (corr.action === "rate") {
      rate = setRate(corr.rate);
    } else {
      rate = setRate(1);
    }
    sendPong(senderId, t0, t1, t2, { errorMs: corr.error * 1000, rate: rate });
  }

  function onMessage(event) {
    try { if (window.PartySyncGuard) window.PartySyncGuard.onMessage(event); } catch (e) {}
    if (event && event.senderId) lastSenderId = event.senderId;
    const msg = event.data || {};
    const type = msg.type;
    if (type === "config") {
      if (typeof msg.acousticOffsetMs === "number") {
        acousticOffsetSec = Math.max(0, msg.acousticOffsetMs) / 1000;
      }
      if (typeof msg.houseLeadMs === "number" && isFinite(msg.houseLeadMs)) {
        houseLeadSecCfg = Math.max(0, msg.houseLeadMs) / 1000;
      }
      if (typeof msg.combinedHlsMedia === "boolean") {
        combinedHlsMedia = msg.combinedHlsMedia;
        if (combinedHlsMedia) combinedFallbackSent = false;
        window.PartySyncCombinedConfigured = true;
      }
      if (typeof msg.deviceName === "string") deviceName = msg.deviceName;
      if (typeof msg.mutedStart === "boolean") mutedStartCfg = msg.mutedStart;
      recordStream(msg);
      applyCombinedPlayer();
      var hello = {
        type: "hello",
        deviceName: deviceName,
        acousticOffsetMs: acousticOffsetSec * 1000,
        houseLeadMs: houseLeadSecCfg * 1000,
        combinedHlsMedia: combinedHlsMedia,
        version: VERSION,
      };
      if (window.PartySyncUrlVideo) {
        try { hello.videoCaps = window.PartySyncUrlVideo.caps(); } catch (e) {}
      }
      context.sendCustomMessage(NAMESPACE, event.senderId, hello);
      return;
    }
    if (type === "clock") {
      noteClock(msg, event.senderId);
    }
    if (type === "mirrorFrame") {
      if (combinedHlsMedia) { teardownCombinedOverlays(); return; }
      if (window.PartySyncMirror) window.PartySyncMirror.frame(msg);
      return;
    }
    if (type === "screen" && window.PartySyncScreens) {
      var sender = event.senderId;
      if (combinedHlsMedia) {
        teardownCombinedOverlays();
      } else if (window.PartySyncMirror) {
        try {
          var mirrorMsg = msg.mirror
            ? Object.assign({}, msg.mirror, {
                audioDelayMs: msg.audioDelayMs || 0,
                houseLeadMs: msg.houseLeadMs || 0
              })
            : msg.mirror;
          window.PartySyncMirror.update(mirrorMsg, function (body) { context.sendCustomMessage(NAMESPACE, sender, body); });
        } catch (e) {}
      }
      if (combinedHlsMedia) {
        /* overlay already torn down */
      } else if (window.PartySyncUrlVideo) {
        try {
          var urlMsg = msg.urlVideo
            ? Object.assign({}, msg.urlVideo, {
                audioDelayMs: msg.audioDelayMs || 0,
                houseLeadMs: msg.houseLeadMs || 0
              })
            : msg.urlVideo;
          window.PartySyncUrlVideo.update(urlMsg, function (body) { context.sendCustomMessage(NAMESPACE, sender, body); });
        } catch (e) {}
      }
      var shown = window.PartySyncScreens.update(msg);
      if (window.PartySyncUrlVideo) {
        try { Object.assign(shown, window.PartySyncUrlVideo.status()); } catch (e) {}
      }
      if (window.PartySyncTouch) {
        // Spotify "Up next" (touch screens only; pp13 draws it in our own panel; absent queue hides it).
        try {
          window.PartySyncTouch.setSender(function (body) { context.sendCustomMessage(NAMESPACE, sender, body); });
          shown.touchUi = window.PartySyncTouch.update(msg.queue);
        } catch (e) { shown.touchUi = { error: String(e) }; }
      }
      context.sendCustomMessage(NAMESPACE, sender, Object.assign({ type: "screenAck", version: VERSION }, shown));
      setTimeout(function () {
        try {
          var later = window.PartySyncScreens.update(msg);
          context.sendCustomMessage(NAMESPACE, sender, Object.assign({ type: "screenAck", version: VERSION, late: true }, later));
        } catch (e) {}
      }, 2500);
    }
  }

  var PP29_RETRY = {
    segment: { maxAttempts: 8, baseDelay: 250, backoffFactor: 1.5, fuzzFactor: 0.2, timeout: 4000, stallTimeout: 1500, connectionTimeout: 2000 },
    manifest: { maxAttempts: 8, baseDelay: 250, backoffFactor: 1.5, fuzzFactor: 0.2, timeout: 3000, stallTimeout: 1500, connectionTimeout: 2000 }
  };
  function enforceRetry(type, request) {
    if (!combinedHlsMedia || !request) return;
    var want = type === 0 ? PP29_RETRY.manifest : (type === 1 ? PP29_RETRY.segment : null);
    if (!want) return;
    var rp = request.retryParameters || {};
    for (var k in want) if (Object.prototype.hasOwnProperty.call(want, k)) rp[k] = want[k];
    request.retryParameters = rp;
  }

  function applyCombinedPlaybackConfig(config) {
    if (!config || !combinedHlsMedia) return config;
    // 0.3 s autoPause starved 1080p60 after a seek (Theator BUFFERING every
    // ~5 s). Combined audio is in this same stream, so a stall is a glitch.
    config.autoPauseDuration = 1.0;
    config.autoResumeDuration = 1.5;
    config.autoResumeNumberOfSegments = 2;
    // Sit-behind must be house lead + this room's delay — the same target
    // catch-up uses (HouseMusicDelay.hlsLiveSyncSec). A fixed 2 s sat ahead
    // of the 3.5 s house clock, left ~1 s of buffer (rebufferingGoal 1 s),
    // and is the same mismatch that made hls.js stutter on Theator 1080p60.
    var delay = (houseLeadSecCfg > 0 ? houseLeadSecCfg : 3.5) + (acousticOffsetSec > 0 ? acousticOffsetSec : 0);
    var shaka = config.shakaConfig || {};
    var manifest = shaka.manifest || {};
    // pp28clock3: Shaka seekRange.end = availability end − this value
    // (presentation_timeline.js getSeekRangeEnd). At lead + delay (3.85 s
    // Basement) the world-clock target sat 0.86 s PAST seekRange.end while
    // 2.8 s inside the buffer (13:01 test), so Shaka cancelled trickPlay and
    // our seeks were refused. Only Shaka's ceiling moves; the target is
    // still UTC − lead − delay. Must stay > 0 (0 means "unset" in hls_parser).
    manifest.defaultPresentationDelay = window.CombinedCatchUp.playableEndDelaySec(houseLeadSecCfg, acousticOffsetSec);
    combinedPresDelaySec = manifest.defaultPresentationDelay;
    // Shaka's default HLS seek range is 0-width: seeks to the house target
    // were rejected and the playhead snapped back to the live edge.
    manifest.availabilityWindowOverride = 30;
    shaka.manifest = manifest;
    // CAF docs: autoPauseDuration is not supported by Shaka Player. Buffer
    // goals have to be set on shakaConfig.streaming (Shaka Network and
    // Buffering tutorial: rebufferingGoal < bufferingGoal).
    var streaming = shaka.streaming || {};
    // pp29e: a fixed 2 s. delay - 1.5 (3.5 s at lead 5) was at or above what
    // the live edge ever holds ahead of the target (3.2-4.4 s measured), so
    // every start / post-seek rebuffer waited until the playhead fell behind
    // (JMGO -300..-560 ms after each jump, 10:46-10:48 Dec 6).
    streaming.rebufferingGoal = REBUFFER_GOAL_SEC;
    streaming.bufferingGoal = Math.max(4.0, delay + 1.0);
    if (streaming.bufferBehind == null) streaming.bufferBehind = 15;
    // One sync controller only: ours, on house-clock PDT. Shaka's liveSync
    // catch-up changes playbackRate toward the live edge and fights that
    // lock (PlayerConfiguration.streaming.liveSync; PR #5304). Default is
    // off; set it explicitly for both the current object shape and the
    // older boolean. Also keep low-latency / VOD rate trim off so a short
    // buffer cannot slip into slow motion.
    if (streaming.liveSync && typeof streaming.liveSync === "object") {
      streaming.liveSync.enabled = false;
    } else {
      streaming.liveSync = { enabled: false };
    }
    streaming.vodDynamicPlaybackRate = false;
    streaming.lowLatencyMode = false;
    // Chromecast Shaka default is 5 s, which would land a house-clock seek
    // five seconds early (PlayerConfiguration.streaming.safeSeekOffset).
    streaming.safeSeekOffset = 0;
    streaming.safeSeekEndOffset = 0;
    // pp28clock9: segment prefetch off. Shaka 4.15 default is 1
    // (player_configuration.js segmentPrefetchLimit). SegmentPrefetch keys
    // its cache by the SegmentReference object (segment_prefetch.js
    // prefetchSegmentsByTime / getPrefetchedSegment: map.has(reference)),
    // but every live HLS playlist refresh builds new reference objects
    // (hls_parser.js createSegments_ -> segmentIndex.mergeAndEvict;
    // segment_index.js merge replaces refs from the first new start), so
    // the prefetched N+1 is never found and is fetched again. 15:45 run:
    // Theator 620/624 and Basement 653/657 segments fetched twice. 0 makes
    // streaming_engine.js skip SegmentPrefetch entirely (limit > 0 check).
    streaming.segmentPrefetchLimit = 0;
    // pp29: a stuck request retries after ~2 s, not 10 s (device default
    // connectionTimeout 10000 / stallTimeout 5000 matched the ~10 s Theator
    // Wi-Fi silences). Also enforced per request in watchSegments().
    streaming.retryParameters = Object.assign({}, streaming.retryParameters || {}, PP29_RETRY.segment);
    var mf = shaka.manifest || {};
    mf.retryParameters = Object.assign({}, mf.retryParameters || {}, PP29_RETRY.manifest);
    shaka.manifest = mf;
    shaka.streaming = streaming;
    config.shakaConfig = shaka;
    return config;
  }

  playerManager.setMediaPlaybackInfoHandler((loadRequest, config) => {
    config.autoPauseDuration = 0.3;
    config.autoResumeDuration = 0.5;
    config.autoResumeNumberOfSegments = 1;
    applyCombinedPlaybackConfig(config);
    return config;
  });

  function teardownCombinedOverlays() {
    try { document.body.classList.remove("ps-mirror"); } catch (e) {}
    if (window.PartySyncMirror) {
      try { window.PartySyncMirror.update(null, function () {}); } catch (e) {}
    }
    if (window.PartySyncUrlVideo) {
      try { window.PartySyncUrlVideo.update(null, function () {}); } catch (e) {}
    }
    try {
      var ov = document.getElementById("ps-mirror-video");
      if (ov) { try { ov.pause(); } catch (e2) {} ov.removeAttribute("src"); try { ov.load(); } catch (e2) {} }
    } catch (e) {}
    try {
      var uv = document.getElementById("ps-url-video");
      if (uv) { try { uv.pause(); } catch (e2) {} uv.removeAttribute("src"); }
    } catch (e) {}
  }

  function applyCombinedPlayer() {
    if (combinedHlsMedia) {
      try {
        var v = combinedEl();
        if (v) { v.muted = false; v.defaultMuted = false; v.removeAttribute("muted"); }
      } catch (e) {}
      teardownCombinedOverlays();
    }
  }

  function shakaPlayer() {
    try {
      if (playerManager && typeof playerManager.getShakaPlayer === "function") {
        var sh = playerManager.getShakaPlayer();
        if (sh) return sh;
      }
    } catch (e) {}
    try {
      var p = playerManager && playerManager.getPlayer && playerManager.getPlayer();
      if (p && (p.getPlayheadTimeAsDate || p.getPresentationStartTimeAsDate)) return p;
    } catch (e) {}
    return null;
  }

  /* pp29 per-segment PDT. uri basename → PROGRAM-DATE-TIME (unix s) from
   * every media-playlist refresh (manifest response filter). Shaka's
   * compiled build renames SegmentReference.syncTime, but SegmentIndex
   * find/get and getUris/getStartTime are exported in 4.15 and 5.3. */
  var segPdt = {}, segPdtN = 0, segPdtLastMs = null, pdtSrcLast = "-";
  function notePlaylist(response) {
    var data = response && response.data;
    if (!data) return;
    var text = typeof data === "string" ? data : new TextDecoder("utf-8").decode(new Uint8Array(data));
    if (text.indexOf("#EXT-X-PROGRAM-DATE-TIME") < 0) return;
    var lines = text.split(/\r?\n/), pdt = null, added = 0;
    for (var i = 0; i < lines.length; i++) {
      var l = lines[i];
      if (l.indexOf("#EXT-X-PROGRAM-DATE-TIME:") === 0) {
        var ms = Date.parse(l.slice(25).trim());
        pdt = isFinite(ms) ? ms / 1000 : null;
      } else if (l && l.charAt(0) !== "#") {
        if (pdt != null) {
          var k = reqKey(l.trim());
          if (segPdt[k] == null) { segPdtN++; added++; }
          segPdt[k] = pdt;
        }
        pdt = null;
      }
    }
    segPdtLastMs = Date.now();
    if (segPdtN > 400) {
      // keep the newest ~120 keys
      var keys = Object.keys(segPdt);
      keys.sort(function (a, b) { return (parseInt(a, 10) || 0) - (parseInt(b, 10) || 0); });
      for (var j = 0; j < keys.length - 120; j++) delete segPdt[keys[j]];
      segPdtN = Object.keys(segPdt).length;
    }
  }
  function frameUnixPerSegment(head) {
    var sh = shakaPlayer();
    if (!sh || typeof sh.getManifest !== "function" || !isFinite(head)) return null;
    var m = sh.getManifest();
    var vs = m && m.variants;
    if (!vs || !vs.length) return null;
    for (var i = 0; i < vs.length; i++) {
      var st = vs[i] && (vs[i].video || vs[i].audio);
      var idx = st && st.segmentIndex;
      if (!idx || typeof idx.find !== "function" || typeof idx.get !== "function") continue;
      var pos = idx.find(head);
      if (pos == null) continue;
      var ref = idx.get(pos);
      if (!ref || typeof ref.getUris !== "function" || typeof ref.getStartTime !== "function") continue;
      var uris = ref.getUris();
      var k = reqKey(uris && uris[0]);
      var pdt = segPdt[k];
      if (pdt == null) continue;
      return pdt + (head - ref.getStartTime());
    }
    return null;
  }

  function combinedFrameUnix(v) {
    try {
      var hd = (v && isFinite(v.currentTime)) ? v.currentTime : null;
      var fs = hd != null ? frameUnixPerSegment(hd) : null;
      if (fs != null && isFinite(fs) && fs > 1e9) { pdtSrcLast = "seg"; return fs; }
    } catch (e) {}
    pdtSrcLast = "tl";
    try {
      var sh = shakaPlayer();
      if (sh) {
        if (typeof sh.getPlayheadTimeAsDate === "function") {
          var ph = sh.getPlayheadTimeAsDate();
          if (ph && !isNaN(ph.getTime()) && ph.getTime() > 0) return ph.getTime() / 1000;
        }
        if (typeof sh.getPresentationStartTimeAsDate === "function") {
          var st = sh.getPresentationStartTimeAsDate();
          if (st && !isNaN(st.getTime()) && st.getTime() > 0 && v && isFinite(v.currentTime)) {
            return st.getTime() / 1000 + v.currentTime;
          }
        }
      }
    } catch (e) {}
    try {
      if (v && typeof v.getStartDate === "function") {
        var d = v.getStartDate();
        if (d && !isNaN(d.getTime()) && d.getTime() > 0) return d.getTime() / 1000 + v.currentTime;
      }
    } catch (e) {}
    if (pdtOriginUnix != null && isFinite(pdtOriginUnix) && v && isFinite(v.currentTime)) {
      return pdtOriginUnix + v.currentTime;
    }
    return null;
  }

  var lastQualAt = 0;
  var lastDecoded = 0;
  var lastFps = 0;

  var combinedElSource = "none";
  function combinedEl() {
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.getMediaElement === "function") {
        var se = sh.getMediaElement();
        if (se) { combinedElSource = "shaka"; return se; }
      }
    } catch (e) {}
    try {
      if (playerManager && typeof playerManager.getMediaElement === "function") {
        var pe = playerManager.getMediaElement();
        if (pe) { combinedElSource = "pm"; return pe; }
      }
    } catch (e) {}
    var q = document.querySelector("video:not(#ps-mirror-video):not(#ps-url-video)");
    combinedElSource = q ? "query" : "none";
    return q;
  }

  /* PP32 VIDEO BEGIN */
  // pp32: frame counters + decode caps for the 4K HEVC (fMP4) rung.
  // presented fps = requestVideoFrameCallback calls (frames composited);
  // unique fps = distinct mediaTime values (new pictures); decoded fps =
  // getVideoPlaybackQuality().totalVideoFrames delta (what fps= always was).
  // Explains the JMGO's fps≈15 reading (Dec 7) without guessing.
  /* pp64: presented fps = delta of metadata.presentedFrames, the browser's own
   * count of frames submitted for composition (WICG video-rvfc §2.2: "allows
   * clients to determine if frames were missed between callbacks"). A callback
   * runs in the page's rendering steps, so under main-thread load callbacks are
   * skipped while frames are still composited: Dec 9 Theator/JMGO/Living Room
   * "presented" fell 30 -> 5 while decoded stayed 30/60. Callbacks per second
   * stay in the log as cbfps; pfSrc says which count pfps is (md / cb). */
  var pp32 = { el: null, presented: 0, unique: 0, lastMediaTime: -1, cb: false, res: "-", base: null, pf: null };
  function pp32Watch(v) {
    if (!v || pp32.el === v) return;
    pp32.el = v;
    pp32.pf = null; pp32.base = null;
    pp32.cb = typeof v.requestVideoFrameCallback === "function";
    if (!pp32.cb) return;
    var tick = function (now, md) {
      if (pp32.el !== v) return;
      pp32.presented++;
      if (md && typeof md.presentedFrames === "number" && isFinite(md.presentedFrames)) pp32.pf = md.presentedFrames;
      if (md) {
        if (md.mediaTime !== pp32.lastMediaTime) { pp32.unique++; pp32.lastMediaTime = md.mediaTime; }
        if (md.width) pp32.res = md.width + "x" + md.height;
      }
      try { v.requestVideoFrameCallback(tick); } catch (e) {}
    };
    try { v.requestVideoFrameCallback(tick); } catch (e) { pp32.cb = false; }
  }
  function pp32Rates(v) {
    pp32Watch(v);
    var q = null;
    try { if (v && v.getVideoPlaybackQuality) q = v.getVideoPlaybackQuality(); } catch (e) {}
    var now = Date.now();
    var cur = {
      at: now, presented: pp32.presented, unique: pp32.unique, pf: pp32.pf,
      total: q ? q.totalVideoFrames : null, dropped: q ? q.droppedVideoFrames : null,
      corrupt: (q && q.corruptedVideoFrames != null) ? q.corruptedVideoFrames : null
    };
    var b = pp32.base;
    pp32.base = cur;
    if (!b || now <= b.at) return null;
    var dt = (now - b.at) / 1000;
    function r(a, z) { return (a != null && z != null) ? (a - z) / dt : null; }
    var res = pp32.res;
    if (res === "-" && v && v.videoWidth) res = v.videoWidth + "x" + v.videoHeight;
    var cbfps = pp32.cb ? r(cur.presented, b.presented) : null;
    var mdfps = (cur.pf != null && b.pf != null && cur.pf >= b.pf) ? r(cur.pf, b.pf) : null;
    return {
      pfps: mdfps != null ? mdfps : cbfps,
      cbfps: cbfps,
      pfSrc: mdfps != null ? "md" : (pp32.cb ? "cb" : "-"),
      ufps: pp32.cb ? r(cur.unique, b.unique) : null,
      dfps: r(cur.total, b.total),
      dropps: r(cur.dropped, b.dropped),
      corrupt: cur.corrupt,
      res: res
    };
  }
  function pp32VideoCaps() {
    var out = {};
    /* PP33 PROBES BEGIN */
    // pp33: one probe per version the Mac can send (DeviceVideoChooser).
    // canDisplayType checks the device AND the connected display (Cast docs).
    // HEVC strings use the tier the encoder really writes (H = High tier).
    var probes = {
      hevc2160p60: ["video/mp4", "hvc1.1.6.H153.B0", 3840, 2160, 60],
      hevc2160p30: ["video/mp4", "hvc1.1.6.H150.B0", 3840, 2160, 30],
      hevc1080p60: ["video/mp4", "hvc1.1.6.H123.B0", 1920, 1080, 60],
      avc1080p60: ["video/mp4", "avc1.64002A", 1920, 1080, 60],
      avc1080p30: ["video/mp4", "avc1.640028", 1920, 1080, 30],
      avc720p30: ["video/mp4", "avc1.4D0028", 1280, 720, 30]
    };
    /* PP33 PROBES END */
    for (var k in probes) {
      if (!Object.prototype.hasOwnProperty.call(probes, k)) continue;
      var p = probes[k];
      try { out[k + "Cast"] = !!context.canDisplayType(p[0], p[1], p[2], p[3], p[4]); } catch (e) { out[k + "Cast"] = null; }
      try { out[k + "Mse"] = !!(window.MediaSource && MediaSource.isTypeSupported(p[0] + "; codecs=\"" + p[1] + "\"")); } catch (e) { out[k + "Mse"] = null; }
    }
    /* PP33 BEGIN */
    // pp33: display caps for the log (not a decision input).
    try {
      if (context.getDeviceCapabilities) out.deviceCaps = JSON.stringify(context.getDeviceCapabilities() || {}).slice(0, 400);
    } catch (e) {}
    /* PP33 END */
    return out;
  }
  /* PP32 VIDEO END */

  function combinedQuality() {
    var v = combinedEl();
    var q = null;
    try { if (v && v.getVideoPlaybackQuality) q = v.getVideoPlaybackQuality(); } catch (e) {}
    var now = Date.now();
    var fps = lastFps;
    var dropped = q ? q.droppedVideoFrames : null;
    if (q && lastQualAt && now > lastQualAt) {
      lastFps = fps = (q.totalVideoFrames - lastDecoded) / ((now - lastQualAt) / 1000);
    }
    if (q) { lastDecoded = q.totalVideoFrames; lastQualAt = now; }
    return { fps: isFinite(fps) ? fps : null, dropped: dropped };
  }

  function num(x, d) { return (typeof x === "number" && isFinite(x)) ? x.toFixed(d) : "-"; }

  function rateReadback() {
    var out = { el: null, sh: null, pm: null };
    try { var v = combinedEl(); if (v && isFinite(v.playbackRate)) out.el = v.playbackRate; } catch (e) {}
    try { var sh = shakaPlayer(); if (sh && typeof sh.getPlaybackRate === "function") out.sh = sh.getPlaybackRate(); } catch (e) {}
    try { if (typeof playerManager.getPlaybackRate === "function") out.pm = playerManager.getPlaybackRate(); } catch (e) {}
    return out;
  }

  /* pp38 HEALTH: cheap TV health in every combinedSync report (Kevin t419u B):
   * JS heap (performance.memory, Chromium only), dropped / total video frames
   * (getVideoPlaybackQuality), receiver uptime and time since the last LOAD. */
  var pp38BootMs = Date.now(), pp38LoadMs = null, pp38Loads = 0;
  try {
    var ET38 = cast.framework.events && cast.framework.events.EventType;
    if (ET38 && typeof ET38.PLAYER_LOAD_COMPLETE === "string")
      playerManager.addEventListener(ET38.PLAYER_LOAD_COMPLETE, function () { pp38LoadMs = Date.now(); pp38Loads++; });
  } catch (e) {}
  function pp38Health() {
    var now = Date.now(), h = { upSec: Math.round((now - pp38BootMs) / 1000), loads: pp38Loads };
    if (pp38LoadMs != null) h.sinceLoadSec = Math.round((now - pp38LoadMs) / 1000);
    try {
      var m = window.performance && window.performance.memory;
      if (m && isFinite(m.usedJSHeapSize)) {
        h.heapUsedMB = Math.round(m.usedJSHeapSize / 104857.6) / 10;
        if (isFinite(m.totalJSHeapSize)) h.heapTotalMB = Math.round(m.totalJSHeapSize / 104857.6) / 10;
        if (isFinite(m.jsHeapSizeLimit)) h.heapLimitMB = Math.round(m.jsHeapSizeLimit / 104857.6) / 10;
      }
    } catch (e) {}
    try {
      var v = combinedEl();
      var vq = v && typeof v.getVideoPlaybackQuality === "function" ? v.getVideoPlaybackQuality() : null;
      if (vq) { h.framesDropped = vq.droppedVideoFrames; h.framesTotal = vq.totalVideoFrames; }
    } catch (e) {}
    return h;
  }

  function reportCombinedSync(err, action, decision) {
    var q = combinedQuality();
    var pq = pp32Rates(combinedEl()); // PP32 HOOK
    var d = decision || {};
    var rb = rateReadback();
    var rate = (typeof d.rate === "number" && isFinite(d.rate) && d.rate > 0) ? d.rate : 1;
    var body = {
      type: "combinedSync",
      errorMs: err * 1000,
      audioErrorMs: err * 1000,
      pictureErrorMs: err * 1000,
      action: action,
      rate: rate,
      rateEl: rb.el,
      rateShaka: rb.sh,
      ratePm: rb.pm,
      effRate: d.effRate,
      rateMode: d.rateMode,
      bufferAheadSec: d.ahead,
      elSource: combinedElSource
    };
    body.diag = (pq ? "pfps=" + num(pq.pfps, 1) + " cbfps=" + num(pq.cbfps, 1) + " pfSrc=" + pq.pfSrc + " mtl=" + mtlTake() + " ufps=" + num(pq.ufps, 1) + " dfps=" + num(pq.dfps, 1) + " dropps=" + num(pq.dropps, 1) + " corrupt=" + (pq.corrupt == null ? "-" : pq.corrupt) + " res=" + pq.res + " " : "") + // PP32 HOOK
      "req=" + num(rate, 3) + " el=" + num(rb.el, 3) + " sh=" + num(rb.sh, 3) +
      " pm=" + num(rb.pm, 3) + " eff=" + num(d.effRate, 3) + " mode=" + (d.rateMode || "-") +
      " ahead=" + num(d.ahead, 2) + " head=" + num(d.head, 2) +
      " buf=" + (d.bufStr || "-") + " sk=" + (d.skStr || "-") +
      (typeof d.seek === "number" ? " seek=" + num(d.seek, 2) : "") +
      (d.seekOut ? " seekVia=" + d.seekOut.via + " seekRb=" + num(d.seekOut.rb, 2) + " pmT=" + num(d.seekOut.pmT, 2) : "") +
      (d.seekCheck ? " seekChk=" + d.seekCheck : "") +
      (d.why ? " why=" + d.why : "") + " src=" + combinedElSource +
      " sameEl=" + (d.sameEl == null ? "-" : (d.sameEl ? "y" : "n")) +
      " state=" + (d.state || "-") +
      " lock=" + (d.lock || "-") + " vol=" + num(d.volNow, 2) + " med=" + num(d.medErr != null ? d.medErr * 1000 : null, 1) +
      " lag=" + num(d.seekLag != null ? d.seekLag * 1000 : null, 0) + " pdt=" + (d.pdtSrc || "-") + " clk=" + (d.clockSrc || "-") + " clkOffMs=" + num(d.clockOffMs, 0) +
      " shakaV=" + (d.shakaV || "-");
    var e = d.el || {};
    function yn(b) { return b == null ? "-" : (b ? "1" : "0"); }
    body.diag += " room=" + num(d.room, 2) + " pdelay=" + num(combinedPresDelaySec, 2) +
      " cancel=" + yn(d.cancelSeen) + " disc=" + (d.probeDiscards == null ? "-" : d.probeDiscards) +
      (d.playHow ? " play=" + d.playHow : "") +
      " p=" + yn(e.paused) + " rs=" + (e.readyState == null ? "-" : e.readyState) +
      " ns=" + (e.networkState == null ? "-" : e.networkState) + " end=" + yn(e.ended) + " sking=" + yn(e.seeking) +
      " shBuf=" + yn(e.shBuffering) + " stalls=" + (e.stalls == null ? "-" : e.stalls) + " gaps=" + (e.gaps == null ? "-" : e.gaps) +
      " ev=" + num(e.elVol, 3) + " em=" + yn(e.elMuted) + " adb=" + (e.adb == null ? "-" : e.adb) + " atr=" + (e.atr == null ? "-" : e.atr) + " rst=" + streamResets +
      " bufT=" + num(e.bufTime, 1) + " dec=" + (e.decoded == null ? "-" : e.decoded) +
      " segs=" + e.segs + " segAge=" + num(e.segAgeSec, 1) +
      (e.rq ? " rq=" + num(e.rq.reqAgeSec, 1) + " open=" + e.rq.open + "/" + num(e.rq.oldestSec, 1) + (e.rq.lost ? " lost=" + e.rq.lost : "") : "") +
      (d.nrec ? " nrec=" + d.nrec : "") +
      (e.errCode != null ? " err=" + e.errCode + ":" + (e.errMsg || "").replace(/\s+/g, "_") : " err=-");
    var vw = d.views || {}, st = d.steer || {};
    function rg(r) { return r ? num(r.start, 2) + "-" + num(r.end, 2) : "-"; }
    body.diag += " caf=" + rg(vw.caf) + " shk=" + rg(vw.shaka) + " elk=" + rg(vw.el) + " bind=" + (d.bind || "-") +
      " avail=" + num(st.avail, 2) + " dly=" + num(st.delay, 2) + " aoff=" + num(st.aoff, 2) +
      " newest=" + num(st.newest, 2) + " msd=" + num(st.msd, 2) + " cfgD=" + num(d.cfgDelay, 2) +
      (st.pe ? " want=" + num(st.pe.wantEnd, 2) + " setD=" + num(st.pe.delay, 2) + " setO=" + num(st.pe.offset, 2) + (st.pe.limited ? " pe=limited" : "") : (st.tl ? " pe=-" : " tl=none")) +
      (st.errSteer ? " steerErr=" + st.errSteer.replace(/\s+/g, "_") : "");
    var hl = pp38Health(); // PP38 HEALTH
    body.health = hl;
    body.diag += " heap=" + (hl.heapUsedMB == null ? "-" : hl.heapUsedMB + "/" + (hl.heapLimitMB == null ? "-" : hl.heapLimitMB)) +
      " vq=" + (hl.framesTotal == null ? "-" : hl.framesDropped + "/" + hl.framesTotal) +
      " up=" + hl.upSec + " ld=" + (hl.sinceLoadSec == null ? "-" : hl.sinceLoadSec) + "/" + hl.loads;
    body.bind = d.bind;
    body.room = d.room;
    body.lock = d.lock;
    body.medErrMs = d.medErr != null ? d.medErr * 1000 : null;
    body.pdtSrc = d.pdtSrc;
    body.clockSrc = d.clockSrc;
    body.clockOffMs = d.clockOffMs;
    body.shakaVersion = d.shakaV;
    body.elPaused = e.paused;
    body.readyState = e.readyState;
    body.networkState = e.networkState;
    body.shBuffering = e.shBuffering;
    body.segAgeSec = e.segAgeSec;
    if (q.fps != null && isFinite(q.fps) && q.fps > 0) body.fps = q.fps;
    if (q.dropped != null) body.droppedFrames = q.dropped;
    if (pq) { body.presentedFps = pq.pfps; body.callbackFps = pq.cbfps; body.presentedSrc = pq.pfSrc; body.uniqueFps = pq.ufps; body.decodedFps = pq.dfps; body.videoRes = pq.res; } // PP32 HOOK
    tellMac(body);
  }

  function cafPlayerState() {
    try {
      var st = playerManager.getPlayerState && playerManager.getPlayerState();
      if (st) return String(st).toLowerCase();
    } catch (e) {}
    return "playing";
  }

  function rangeOf(s, e) {
    return (isFinite(s) && isFinite(e) && e > s) ? { start: s, end: e } : null;
  }
  // All seekable views, kept apart so the log can say which end binds.
  function combinedSeekableViews() {
    var out = { caf: null, shaka: null, el: null };
    try {
      var live = playerManager.getLiveSeekableRange && playerManager.getLiveSeekableRange();
      if (live) out.caf = rangeOf(live.start, live.end);
    } catch (e) {}
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.seekRange === "function") {
        var sr = sh.seekRange();
        if (sr) out.shaka = rangeOf(sr.start, sr.end);
      }
    } catch (e) {}
    try {
      var el = combinedEl();
      if (el && el.seekable && el.seekable.length) out.el = rangeOf(el.seekable.start(0), el.seekable.end(el.seekable.length - 1));
    } catch (e) {}
    return out;
  }
  // The lock obeys Shaka's own range (and the element's, which Shaka sets
  // from the same timeline). CAF's range is only reported.
  function combinedSeekableRange(views) {
    var v = views || combinedSeekableViews();
    var start = null, end = null;
    [v.shaka, v.el].forEach(function (r) {
      if (!r) return;
      if (start == null) { start = r.start; end = r.end; }
      else { start = Math.max(start, r.start); end = Math.min(end, r.end); }
    });
    if (start == null && v.caf) { start = v.caf.start; end = v.caf.end; }
    if (start == null || !(end > start)) return null;
    return { start: start, end: end };
  }
  function bindingOf(v) {
    var best = null, name = "-";
    ["shaka", "el", "caf"].forEach(function (k) {
      if (v[k] && (best == null || v[k].end < best - 0.005)) { best = v[k].end; name = k; }
    });
    return name;
  }

  // Shaka's PresentationTimeline (exported getSegmentAvailabilityEnd /
  // getDelay / setDelay / getAvailabilityTimeOffset / setAvailabilityTimeOffset
  // / getMaxSegmentEndTime / getMaxSegmentDuration). getManifest() warns on
  // every call, so it is read once per Shaka instance.
  var tlFor = null, tlObj = null;
  function shakaTimeline(sh) {
    if (!sh) return null;
    if (tlFor === sh && tlObj) return tlObj;
    try {
      var m = typeof sh.getManifest === "function" ? sh.getManifest() : null;
      var tl = m && m.presentationTimeline;
      if (tl && typeof tl.getSegmentAvailabilityEnd === "function" && typeof tl.setDelay === "function") {
        tlFor = sh; tlObj = tl; return tl;
      }
    } catch (e) {}
    return null;
  }
  var lastPe = null;
  function steerPlayableEnd(sh, targetMedia, ranges) {
    var tl = shakaTimeline(sh);
    var info = { tl: !!tl };
    if (!tl) return info;
    try {
      if (typeof tl.isLive === "function" && !tl.isLive()) { info.live = false; return info; }
      info.avail = tl.getSegmentAvailabilityEnd();
      info.delay = tl.getDelay();
      info.aoff = typeof tl.getAvailabilityTimeOffset === "function" ? tl.getAvailabilityTimeOffset() : 0;
      info.newest = typeof tl.getMaxSegmentEndTime === "function" ? tl.getMaxSegmentEndTime() : null;
      info.msd = typeof tl.getMaxSegmentDuration === "function" ? tl.getMaxSegmentDuration() : null;
      var bufEnd = (ranges && ranges.length) ? ranges[ranges.length - 1].end : null;
      var newest = isFinite(info.newest) && info.newest > 0 ? info.newest : bufEnd;
      if (targetMedia == null || !isFinite(targetMedia) || newest == null) return info;
      var pe = window.CombinedCatchUp.playableEnd({ availEnd: info.avail, availOffset: info.aoff, targetMedia: targetMedia, newestEnd: newest });
      if (!pe) return info;
      info.pe = pe;
      if (typeof tl.setAvailabilityTimeOffset === "function" && Math.abs(pe.offset - (info.aoff || 0)) > 0.05) {
        tl.setAvailabilityTimeOffset(pe.offset); info.set = true;
      }
      if (Math.abs(pe.delay - info.delay) > 0.05) { tl.setDelay(pe.delay); info.set = true; }
      lastPe = pe;
    } catch (e) { info.errSteer = String(e).slice(0, 40); }
    return info;
  }

  // One seek method: the media element Shaka plays into. Setting currentTime
  // is how Shaka's own playhead seeks (playhead.js) and how CAF's element
  // player implements seek; Shaka's onSeeking_ handler then repositions
  // inside its seekRange. CAF PlayerManager.seek is NOT used for catch-up:
  // its live path drops any seek < 1 s from getCurrentTimeSec() ("ignore
  // seek which tries to jump to too close time") and any seek while a previous
  // one is unfinished. playerManager.seek only if there is no element.
  // The target was already checked to be inside buffered + seekable media
  // with a margin behind the edge (CombinedCatchUp.step); no clamping here.
  function seekCombined(t, src) {
    t = Math.max(0, t);
    nlOwnSeek = src || "lock";
    var out = { via: "none", rb: null, pmT: null };
    try { if (playerManager && typeof playerManager.getCurrentTimeSec === "function") out.pmT = playerManager.getCurrentTimeSec(); } catch (e) {}
    try {
      var v = combinedEl();
      if (v) {
        v.currentTime = t;
        nlOwnSeek = null;
        out.via = "el"; out.rb = v.currentTime;
        return out;
      }
    } catch (e) { out.err = String(e).slice(0, 30); }
    nlOwnSeek = null;
    try {
      if (playerManager && typeof playerManager.seek === "function") { nlPush({ e: "pmseek", to: t, src: src || "lock" }); playerManager.seek(t); out.via = "pm"; }
    } catch (e) {}
    return out;
  }

  // Shaka owns the element's rate (PlayRateController). trickPlay(rate, false)
  // / cancelTrickPlay() is the exported API its own liveSync uses; without
  // Shaka fall back to the element. Only touch it when the wanted rate changes.
  var lastAppliedRate = 1;
  var combinedPresDelaySec = null;
  // True when Shaka put the rate back to 1 since our last trickPlay(>1):
  // its timeupdate listener cancels at floor(currentTime) >= floor(seekRange.end).
  function shakaCancelledSinceLastTick() {
    if (!(lastAppliedRate > 1.001)) return false;
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.getPlaybackRate === "function") return Math.abs(sh.getPlaybackRate() - 1) < 0.001;
    } catch (e) {}
    return false;
  }

  // Segment arrivals, from Shaka's networking engine (RequestType.SEGMENT = 1).
  var segFilterOn = null, lastSegAtMs = null, segCount = 0;
  // pp28clock6: playlist (0) / segment (1) requests sent and not yet answered.
  var reqOpen = {}, lastReqAtMs = null, reqLost = 0;
  function reqKey(u) { return String(u || "").replace(/^.*\//, "").slice(0, 40); }
  /* pp63: CAF clears every Shaka request and response filter when it sets up
   * each LOAD (cast_receiver_framework.js: getNetworkingEngine()
   * .clearAllRequestFilters() / .clearAllResponseFilters(), then registers its
   * own), while the Shaka player object stays the same. pp61 keyed "already
   * registered" on the player, so after a STOP + LOAD on a running receiver
   * our filters were gone for good: Dec 9 JMGO 17:26:45 and Living Room
   * 17:32:46 sent no seg/pl records, and per-segment PDT fell back to the
   * Shaka timeline (pdt=tl) for the rest of the party.
   * Shaka keeps filters in a Set (lib/net/networking_engine.js, v3.3-v5.3),
   * so re-adding the SAME two functions on every 1 s tick is a no-op while
   * they are still there and puts them back within a tick after CAF cleared
   * them. Diagnostics only; playback is untouched. */
  function segResponseFilter(type, response) {
    if (type === 0) { try { notePlaylist(response); } catch (e) {} }
    if (type === 1) { segCount++; lastSegAtMs = Date.now(); }
    if (type === 0 || type === 1) {
      segFilterHits++;
      try { delete reqOpen[reqKey(response && (response.originalUri || response.uri))]; } catch (e) {}
      try { nlResponse(type, response); } catch (e) {}
    }
  }
  function segRequestFilter(type, request) {
    if (type !== 0 && type !== 1) return;
    try { enforceRetry(type, request); } catch (e) {}
    var now = Date.now();
    lastReqAtMs = now;
    try { reqOpen[reqKey(request && request.uris && request.uris[0])] = now; } catch (e) {}
    try { nlRequest(type, request); } catch (e) {}
  }
  var segFilterNe = null, segFilterHits = 0;
  function watchSegments() {
    var sh = shakaPlayer();
    if (!sh) return;
    try {
      var ne = typeof sh.getNetworkingEngine === "function" ? sh.getNetworkingEngine() : null;
      if (!ne || typeof ne.registerResponseFilter !== "function") return;
      ne.registerResponseFilter(segResponseFilter);
      if (typeof ne.registerRequestFilter === "function") ne.registerRequestFilter(segRequestFilter);
      segFilterNe = ne;
      if (segFilterOn !== sh) {
        try { nlWatchShaka(sh, ne); } catch (e) {}
        segFilterOn = sh;
      }
    } catch (e) {}
  }
  // pp63: also re-add them as soon as a LOAD starts / completes (no 1 s gap).
  try {
    var ET63 = cast.framework.events.EventType;
    ["PLAYER_LOADING", "PLAYER_LOAD_COMPLETE"].forEach(function (k) {
      if (ET63 && typeof ET63[k] === "string") {
        playerManager.addEventListener(ET63[k], function () { try { watchSegments(); } catch (e) {} });
      }
    });
  } catch (e) {}

  function requestDiag() {
    var now = Date.now(), n = 0, oldest = null;
    for (var k in reqOpen) {
      if (!Object.prototype.hasOwnProperty.call(reqOpen, k)) continue;
      var age = (now - reqOpen[k]) / 1000;
      if (age > 60) { delete reqOpen[k]; reqLost++; continue; }
      n++;
      if (oldest == null || age > oldest) oldest = age;
    }
    return { reqAgeSec: lastReqAtMs == null ? null : (now - lastReqAtMs) / 1000, open: n, oldestSec: oldest, lost: reqLost };
  }

  /* pp28clock7: diagnostics only. Nothing here changes playback: it reads
   * Shaka/CAF/element state and batches records to the Mac once a second
   * (type "netlog"). u = house-clock (Mac UTC) ms, so the Mac can line each
   * record up with its own HTTP connection log.
   *  q  request start (filter ran; Shaka is about to send)   c  completed
   *  r  Shaka NetworkingEngine 'retry' (code 7003 = TIMEOUT abort by Shaka's
   *     connectionTimeout/stallTimeout timers; 1001/1002 = HTTP/network error)
   *  ev Shaka player event (gapjumped, stalldetected, buffering, manifestupdated, error)
   *  el media element event (seeking, seeked, waiting, stalled)
   *  set currentTime write: src (our code, or "ext" + stack = Shaka/CAF)
   *  j  play-head jump seen by the 1 s tick, with buffered/seekable/PDT
   *  rp retryParameters on the first request of each type; cfg effective config */
  var NL_MAX = 240;
  var nl = [], nlDropped = 0, nlSeq = 0, nlReq = {}, nlRpSeen = {}, nlCfgFor = null, nlShFor = null, nlElFor = null;
  var nlOwnSeek = null, nlLastTick = null, nlLastTU = null;
  function nlNow() {
    try { var c = window.PartySyncHouseClock; if (c && c.ready && c.ready()) return Math.round(c.unixNow() * 1000); } catch (e) {}
    return null;
  }
  function nlPush(rec) {
    rec.u = nlNow(); rec.dn = Date.now();
    if (nl.length >= NL_MAX) { nlDropped++; return; }
    nl.push(rec);
  }
  function nlHead() { try { var v = combinedEl(); return v ? Math.round(v.currentTime * 1000) / 1000 : null; } catch (e) { return null; } }
  function nlRp(rp) {
    if (!rp) return null;
    var o = {};
    ["maxAttempts", "baseDelay", "backoffFactor", "fuzzFactor", "timeout", "stallTimeout", "connectionTimeout"].forEach(function (k) { if (rp[k] !== undefined) o[k] = rp[k]; });
    return o;
  }
  function nlRequest(type, request) {
    var uri = request && request.uris && request.uris[0];
    var k = reqKey(uri), id = ++nlSeq;
    if (nlReq[k]) nlPush({ e: "dup", k: k, id: nlReq[k].id, age: Date.now() - nlReq[k].t });
    nlReq[k] = { id: id, t: Date.now(), ty: type };
    nlPush({ e: "q", id: id, ty: type, k: k });
    if (!nlRpSeen[type]) { nlRpSeen[type] = true; nlPush({ e: "rp", ty: type, rp: nlRp(request && request.retryParameters) }); }
  }
  function nlResponse(type, response) {
    var k = reqKey(response && (response.originalUri || response.uri));
    var o = nlReq[k]; delete nlReq[k];
    var rq = response && response.originalRequest;
    var b = null; try { b = response.data ? response.data.byteLength : null; } catch (e) {}
    nlPush({ e: "c", id: o ? o.id : null, ty: type, k: k, age: o ? Date.now() - o.t : null,
      ms: response && response.timeMs, ttfb: rq && rq.timeToFirstByte, b: b, st: response && response.status });
  }
  function nlStack() {
    var st = ""; try { st = String(new Error().stack || ""); } catch (e) {}
    var lines = st.split("\n").slice(3, 9).map(function (l) {
      var m = l.match(/at (\S+)?.*?([\w\-.]+\.js)[^:]*:(\d+):(\d+)/);
      return m ? ((m[1] && m[1] !== "Object.set" ? m[1] + "@" : "") + m[2] + ":" + m[3] + ":" + m[4]) : l.trim().slice(0, 40);
    });
    return lines.join(" < ").slice(0, 360);
  }
  function nlWatchEl(v) {
    if (!v || nlElFor === v) return;
    nlElFor = v;
    try {
      var p = v, desc = null;
      while (p && !(desc = Object.getOwnPropertyDescriptor(p, "currentTime"))) p = Object.getPrototypeOf(p);
      if (desc && desc.get && desc.set) {
        Object.defineProperty(v, "currentTime", {
          configurable: true, enumerable: true,
          get: function () { return desc.get.call(this); },
          set: function (t) {
            var from = null; try { from = desc.get.call(this); } catch (e) {}
            try {
              var rec = { e: "set", from: from, to: t, src: nlOwnSeek || "ext" };
              if (!nlOwnSeek) rec.stk = nlStack();
              nlPush(rec);
            } catch (e) {}
            desc.set.call(this, t);
          }
        });
      }
    } catch (e) {}
    nlHookPlayPause(v);
    if (typeof v.addEventListener === "function") {
      ["seeking", "seeked", "waiting", "stalled", "emptied", "abort"].forEach(function (name) {
        try { v.addEventListener(name, function () { nlPush({ e: "el", n: name, h: nlHead(), last: nlLastTU }); }); } catch (e) {}
      });
      // pp28clock9: start-up diagnostics (Theator sat paused with 5 s buffered).
      ["play", "pause", "playing", "ratechange", "canplay", "canplaythrough", "loadeddata", "suspend"].forEach(function (name) {
        try { v.addEventListener(name, function () { var r = nlElState(v); r.e = "el"; r.n = name; nlPush(r); }); } catch (e) {}
      });
      try { v.addEventListener("timeupdate", function () { try { nlLastTU = Math.round(desc0(v) * 1000) / 1000; } catch (e) {} }); } catch (e) {}
    }
  }
  function desc0(v) { return v.currentTime; }
  /* pp28clock9: diagnostics only. Who calls play()/pause() on the media
   * element (CAF, Shaka or us), the element state at that moment, and how
   * the play() promise settles (NotAllowedError / AbortError / ok). The
   * original method runs unchanged and its own promise is returned. */
  function nlElState(v) {
    var r = { h: nlHead() };
    try {
      r.p = v.paused ? 1 : 0; r.rs = v.readyState; r.sk = v.seeking ? 1 : 0; r.rate = v.playbackRate;
      r.ap = v.autoplay ? 1 : 0; r.mu = v.muted ? 1 : 0; r.vol = v.volume;
      r.vis = (typeof document !== "undefined" && document.visibilityState) || "-";
    } catch (e) {}
    try { r.caf = playerManager.getPlayerState(); } catch (e) {}
    return r;
  }
  function nlSettle(pr, id) {
    if (!pr || typeof pr.then !== "function") return;
    try {
      pr.then(function () { nlPush({ e: "playres", id: id, ok: 1, h: nlHead() }); },
        function (err) { nlPush({ e: "playres", id: id, ok: 0, err: String((err && err.name) || err), msg: String((err && err.message) || "").slice(0, 120), h: nlHead() }); });
    } catch (e) {}
  }
  var nlCallSeq = 0;
  function nlHookPlayPause(v) {
    ["play", "pause"].forEach(function (name) {
      try {
        var orig = v[name];
        if (typeof orig !== "function" || orig.__ps9) return;
        var wrapped = function () {
          var id = ++nlCallSeq;
          if (name === "pause") elPauseCallAt = Date.now();
          try { var r = nlElState(this); r.e = "call"; r.n = name; r.id = id; r.src = nlOwnPlay || "ext"; if (!nlOwnPlay) r.stk = nlStack(); nlPush(r); } catch (e) {}
          var out = orig.apply(this, arguments);
          if (name === "play") nlSettle(out, id);
          return out;
        };
        wrapped.__ps9 = true;
        v[name] = wrapped;
      } catch (e) {}
    });
  }
  var nlOwnPlay = null, nlSysWatched = false;

  /* pp28clock9b: resume a pause nobody asked for. Theator (Google TV
   * Streamer) 21:14 and 21:21 cold starts, play()/pause() hooked: the element
   * fired 'pause' 20-250 ms after it started playing (after CAF's start-time
   * seek, after our catch-up seeks, after plain plays) during the first
   * ~25-40 s after LOAD, with NO pause() call from CAF, Shaka or this file
   * and CAF still PLAYING/BUFFERING (never PAUSED). CAF's 500 ms progress
   * watchdog then reports BUFFERING, so it looked like a buffering stall; the
   * lock only retried play after 4 s and then every ~15 s (40 s start). Every
   * play() resolved ok. A pause that no script and no sender asked for is
   * resumed after a short beat, at most once a second. Pauses asked for by
   * CAF/the Mac (pause() call, REQUEST_PAUSE, CAF PAUSED) are left alone. */
  var UNCMD_RESUME_DELAY_MS = 300, UNCMD_RESUME_MIN_GAP_MS = 1000;
  /* pp29c: the Theator pauses ~30-250 ms after every seek and every start
   * (Run B 02:10, element volume 0.001, so not the audibility edge). A 300 ms
   * beat plus the 1 s gap cost 0.3-1.0 s per jump. Inside 2 s of a seek or a
   * "playing" edge, resume at once and skip the gap (3 per window). */
  var UNCMD_QUICK_WINDOW_MS = 2000, UNCMD_QUICK_MAX = 3, uncmdEdgeAt = 0, uncmdQuickUsed = 0;
  function uncmdEdge() { uncmdEdgeAt = Date.now(); uncmdQuickUsed = 0; }
  function uncmdQuick(nowMs) {
    var edge = Math.max(uncmdEdgeAt, seekingAtMs || 0);
    if (edge !== uncmdEdgeAt && nowMs - edge < UNCMD_QUICK_WINDOW_MS) { uncmdEdgeAt = edge; uncmdQuickUsed = 0; }
    return nowMs - uncmdEdgeAt < UNCMD_QUICK_WINDOW_MS && uncmdQuickUsed < UNCMD_QUICK_MAX;
  }
  var elPauseCallAt = 0, cafPauseReqAt = 0, uncmdResumeAt = 0, uncmdResumes = 0, uncmdTimer = null, uncmdFor = null;
  function pauseWasAsked(nowMs) {
    if (nowMs - elPauseCallAt < 1500) return "pause-call";
    if (nowMs - cafPauseReqAt < 3000) return "request-pause";
    var st = null; try { st = playerManager.getPlayerState(); } catch (e) {}
    if (st === "PAUSED" || st === "IDLE") return "caf-" + st;
    return null;
  }
  function uncmdResumeNow(v, quick) {
    uncmdTimer = null;
    try {
      if (!combinedHlsMedia || !v || !v.paused || v.ended) return;
      var now = Date.now(), asked = pauseWasAsked(now);
      if (asked) { nlPush({ e: "uncmd", n: "skip", why: asked, h: nlHead() }); return; }
      var wait = quick ? 0 : uncmdResumeAt + UNCMD_RESUME_MIN_GAP_MS - now;
      if (wait > 0) { uncmdTimer = setTimeout(function () { uncmdResumeNow(v); }, wait); return; }
      uncmdResumeAt = now; uncmdResumes++;
      var how = playCombined(v);
      nlPush({ e: "uncmd", n: "resume", how: how, cnt: uncmdResumes, quick: quick ? 1 : 0, h: nlHead() });
    } catch (e) {}
  }
  function onCombinedPause(v) {
    try {
      if (!combinedHlsMedia || v.ended) return;
      var asked = pauseWasAsked(Date.now());
      var r = nlElState(v); r.e = "uncmd"; r.n = asked ? "asked" : "pause"; if (asked) r.why = asked; nlPush(r);
      if (asked || uncmdTimer) return;
      if (uncmdQuick(Date.now())) {
        uncmdQuickUsed++;
        uncmdTimer = setTimeout(function () { uncmdResumeNow(v, true); }, 0);
        return;
      }
      uncmdTimer = setTimeout(function () { uncmdResumeNow(v); }, UNCMD_RESUME_DELAY_MS);
    } catch (e) {}
  }
  function attachPauseGuard(v) {
    if (!v || uncmdFor === v || typeof v.addEventListener !== "function") return;
    uncmdFor = v;
    nlHookPlayPause(v);
    try { v.addEventListener("pause", function () { onCombinedPause(v); }); } catch (e) {}
    try { v.addEventListener("playing", function () { if (Date.now() - uncmdEdgeAt >= UNCMD_QUICK_WINDOW_MS) uncmdEdge(); }); } catch (e) {}
  }
  var pauseReqWatched = false;
  function watchPauseRequests() {
    if (pauseReqWatched) return;
    pauseReqWatched = true;
    try {
      var ET = cast.framework.events && cast.framework.events.EventType;
      if (ET && typeof ET.REQUEST_PAUSE === "string") playerManager.addEventListener(ET.REQUEST_PAUSE, function () { cafPauseReqAt = Date.now(); });
    } catch (e) {}
    // Diagnostics: Cast audio focus (core_features "Backgrounding from voice activity"). Passed through unchanged.
    try {
      var FT = cast.framework.messages && cast.framework.messages.MessageType && cast.framework.messages.MessageType.FOCUS_STATE;
      if (FT) playerManager.setMessageInterceptor(FT, function (req) { nlPush({ e: "focus", s: req && req.state, h: nlHead() }); return req; });
    } catch (e) {}
  }
  function nlWatchSystem() {
    if (nlSysWatched) return;
    nlSysWatched = true;
    try {
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", function () { nlPush({ e: "vis", s: document.visibilityState, h: nlHead() }); });
      }
    } catch (e) {}
    try {
      var SE = cast.framework.system && cast.framework.system.EventType;
      if (SE && typeof context.addEventListener === "function") {
        if (SE.VISIBILITY_CHANGED) context.addEventListener(SE.VISIBILITY_CHANGED, function (ev) { nlPush({ e: "sys", n: "visibility", v: ev && ev.isVisible, h: nlHead() }); });
        if (SE.STANDBY_CHANGED) context.addEventListener(SE.STANDBY_CHANGED, function (ev) { nlPush({ e: "sys", n: "standby", v: ev && ev.isStandby, h: nlHead() }); });
      }
    } catch (e) {}
    try {
      var ET = cast.framework.events && cast.framework.events.EventType;
      if (ET) {
        ["PLAYER_LOAD_COMPLETE", "PLAY", "PAUSE", "PLAYING", "BUFFERING", "REQUEST_PLAY", "REQUEST_PAUSE", "REQUEST_SEEK"].forEach(function (k) {
          if (typeof ET[k] !== "string") return;
          playerManager.addEventListener(ET[k], function (ev) {
            var r = { e: "caf", n: k, h: nlHead() };
            try { if (ev && ev.isBuffering != null) r.on = ev.isBuffering ? 1 : 0; } catch (e) {}
            try { r.st = playerManager.getPlayerState(); } catch (e) {}
            nlPush(r);
          });
        });
      }
    } catch (e) {}
  }
  function nlWatchShaka(sh, ne) {
    if (!sh || nlShFor === sh) return;
    nlShFor = sh;
    try { nlWatchEl(sh.getMediaElement && sh.getMediaElement()); } catch (e) {}
    if (ne && typeof ne.addEventListener === "function") {
      try {
        ne.addEventListener("retry", function (ev) {
          var er = ev && ev.error, uri = er && er.data && er.data[0];
          var k = reqKey(uri), o = nlReq[k];
          nlPush({ e: "r", k: k, id: o ? o.id : null, age: o ? Date.now() - o.t : null,
            code: er && er.code, cat: er && er.category, http: er && er.data && typeof er.data[1] === "number" ? er.data[1] : null });
        });
      } catch (e) {}
    }
    if (typeof sh.addEventListener === "function") {
      ["gapjumped", "stalldetected", "buffering", "manifestupdated", "error"].forEach(function (name) {
        try {
          sh.addEventListener(name, function (ev) {
            var rec = { e: "ev", n: name, h: nlHead() };
            if (name === "buffering") rec.on = !!(ev && ev.buffering);
            if (name === "error") { var d = ev && ev.detail; rec.code = d && d.code; rec.sev = d && d.severity; }
            if (name === "manifestupdated" || name === "gapjumped" || name === "stalldetected") {
              try { var r = sh.seekRange(); rec.sk = r.start.toFixed(2) + "-" + r.end.toFixed(2); } catch (e) {}
              try { rec.buf = rangesStr(combinedBufferedRanges(combinedEl())); } catch (e) {}
            }
            nlPush(rec);
          });
        } catch (e) {}
      });
    }
  }
  function nlConfig(sh) {
    if (!sh || nlCfgFor === sh) return;
    nlCfgFor = sh;
    try {
      var cf = sh.getConfiguration && sh.getConfiguration();
      if (cf) nlPush({ e: "cfg", s: nlRp(cf.streaming && cf.streaming.retryParameters), m: nlRp(cf.manifest && cf.manifest.retryParameters),
        stall: cf.streaming && cf.streaming.stallEnabled, stallThr: cf.streaming && cf.streaming.stallThreshold,
        gap: cf.streaming && cf.streaming.gapDetectionThreshold, jump: cf.streaming && cf.streaming.gapJumpTimerTime,
        pf: cf.streaming && cf.streaming.segmentPrefetchLimit, rg: cf.streaming && cf.streaming.rebufferingGoal });
    } catch (e) {}
  }
  function nlTick(head, ranges, seekable, frameUnix, state) {
    var wall = Date.now();
    try { nlWatchSystem(); } catch (e) {}
    try { nlWatchEl(combinedEl()); } catch (e) {}
    try { nlConfig(shakaPlayer()); } catch (e) {}
    if (nlLastTick && isFinite(head) && isFinite(nlLastTick.head)) {
      var dh = head - nlLastTick.head, dw = (wall - nlLastTick.wall) / 1000;
      if (dh < -0.25 || dh > dw * 1.1 + 1.0) {
        nlPush({ e: "j", from: nlLastTick.head, to: head, dw: Math.round(dw * 1000) / 1000,
          fu0: nlLastTick.fu, fu: frameUnix, buf0: nlLastTick.buf, buf: rangesStr(ranges),
          sk0: nlLastTick.sk, sk: seekable ? seekable.start.toFixed(2) + "-" + seekable.end.toFixed(2) : "-", st: state });
      }
    }
    nlLastTick = { head: head, wall: wall, fu: frameUnix, buf: rangesStr(ranges),
      sk: seekable ? seekable.start.toFixed(2) + "-" + seekable.end.toFixed(2) : "-" };
  }
  function nlFlush() {
    if (!combinedHlsMedia && !nl.length) return;
    var open = [], now = Date.now();
    for (var k in nlReq) {
      if (!Object.prototype.hasOwnProperty.call(nlReq, k)) continue;
      var age = now - nlReq[k].t;
      if (age > 60000) { delete nlReq[k]; continue; }
      if (age >= 1500) open.push([k, nlReq[k].id, age]);
    }
    if (!nl.length && !open.length) return;
    var recs = nl; nl = [];
    tellMac({ type: "netlog", dev: deviceName, u: nlNow(), dn: now, recs: recs, open: open, dropped: nlDropped });
  }

  function elementDiag(v) {
    var d = {};
    try {
      if (v) {
        d.paused = !!v.paused; d.ended = !!v.ended; d.seeking = !!v.seeking;
        d.readyState = v.readyState; d.networkState = v.networkState;
        // pp29e: what the element really outputs (Theator no-audio question).
        d.elVol = v.volume; d.elMuted = !!v.muted;
        if (typeof v.webkitAudioDecodedByteCount === "number") d.adb = v.webkitAudioDecodedByteCount;
        if (v.audioTracks && typeof v.audioTracks.length === "number") d.atr = v.audioTracks.length;
        if (v.error) { d.errCode = v.error.code; d.errMsg = String(v.error.message || "").slice(0, 60); }
      }
    } catch (e) {}
    try {
      var sh = shakaPlayer();
      if (sh) {
        if (typeof sh.isBuffering === "function") d.shBuffering = !!sh.isBuffering();
        if (typeof sh.getStats === "function") {
          var st = sh.getStats() || {};
          d.stalls = st.stallsDetected; d.gaps = st.gapsJumped; d.bufTime = st.bufferingTime;
          d.decoded = st.decodedFrames; d.droppedSh = st.droppedFrames; d.playTime = st.playTime;
        }
      }
    } catch (e) {}
    d.segs = segCount;
    d.segAgeSec = lastSegAtMs == null ? null : (Date.now() - lastSegAtMs) / 1000;
    d.rq = requestDiag();
    return d;
  }

  function playCombined(v) {
    var how = [];
    try { if (playerManager && typeof playerManager.play === "function") { playerManager.play(); how.push("pm"); } } catch (e) {}
    try {
      if (v && v.paused && typeof v.play === "function") {
        nlOwnPlay = "lock";
        var pr;
        try { pr = v.play(); } finally { nlOwnPlay = null; }
        how.push("el");
        if (pr && typeof pr.catch === "function") pr.catch(function () {});
      }
    } catch (e) {}
    return how.join("+") || "none";
  }

  function applyCatchUpRate(v, rate) {
    if (typeof rate !== "number" || !isFinite(rate) || rate <= 0) return;
    var sh = shakaPlayer();
    var current = lastAppliedRate;
    try { if (sh && typeof sh.getPlaybackRate === "function") current = sh.getPlaybackRate(); else if (v) current = v.playbackRate; } catch (e) {}
    if (Math.abs(current - rate) < 0.001 && Math.abs(lastAppliedRate - rate) < 0.001) return;
    try {
      if (sh && typeof sh.trickPlay === "function" && typeof sh.cancelTrickPlay === "function") {
        if (Math.abs(rate - 1) < 0.001) sh.cancelTrickPlay();
        else sh.trickPlay(rate, false);
      } else if (v) {
        v.playbackRate = rate;
      }
      lastAppliedRate = rate;
    } catch (e) {}
  }

  /* pp29 element-volume fades. The lock only says vol 0|1 and fade on a
   * jump; ramps run here on a 20 ms timer. The seek waits for the fade-out,
   * the fade-in waits 250 ms after 'seeked'. */
  var volNow = null, volTarget = 1, volTimer = null, fadeSeekPending = null, fadeSeekAtMs = 0, volDone = null, fadeSeekOut = null, seekedAtMs = null, seekingNow = false, seekingAtMs = 0;
  /* pp29b: never drive the element to volume 0. Chromium treats a player
   * at volume 0 as inaudible, so 0 → >0 makes it audible again and asks the
   * platform for audio focus; on the Theator (Google TV Streamer) that
   * arrives as an uncommanded pause ~1 s after every fade-in (Dec 6 01:58:
   * all 5 pauses at vol 0.067/0.133), costing 0.3–0.5 s after each jump.
   * 0.001 (−60 dB) is silent in a room and keeps the player audible. */
  var VOL_FLOOR = 0.001;
  function volApply(v, x) { try { if (v) v.volume = Math.max(VOL_FLOOR, Math.min(1, x)); } catch (e) {} volNow = x; }
  function volRamp(v, to, ms, done) {
    if (volTimer) { clearInterval(volTimer); volTimer = null; }
    // A replaced ramp never runs its done(): drop a fade-seek it was carrying.
    if (volDone) volDone.dead = true;
    volDone = done || null;
    fadeSeekPending = null;
    var from = volNow == null ? (v ? v.volume : 1) : volNow;
    var steps = Math.max(1, Math.round(ms / 20)), i = 0;
    if (Math.abs(from - to) < 0.001) { volApply(v, to); if (done) done(); return; }
    volTimer = setInterval(function () {
      i++;
      volApply(v, from + (to - from) * Math.min(1, i / steps));
      if (i >= steps) { clearInterval(volTimer); volTimer = null; if (done) done(); }
    }, 20);
  }
  function watchSeeked(v) {
    if (!v || v.__ps29Seeked) return;
    v.__ps29Seeked = true;
    try {
      v.addEventListener("seeking", function () { seekingNow = true; seekingAtMs = Date.now(); });
      v.addEventListener("seeked", function () { seekingNow = false; seekedAtMs = Date.now(); });
    } catch (e) {}
  }
  function applyLockVolume(v, d) {
    watchSeeked(v);
    var want = (mutedStartCfg === false) ? 1 : (d.vol === 0 ? 0 : 1);
    if (volNow == null) volApply(v, want === 0 ? 0 : (v ? v.volume : 1));
    if (typeof d.seek === "number" && isFinite(d.seek) && (d.fade || want === 0) && d.action === "jump") {
      // fade out, then seek
      var t = d.seek;
      var afterFade = function () {
        if (afterFade.dead) return;
        afterFade.dead = true;
        if (volDone === afterFade) volDone = null;
        fadeSeekPending = null;
        try { fadeSeekOut = seekCombined(t); } catch (e) {}
      };
      volRamp(v, 0, d.fade ? 120 : 0, afterFade);
      if (volTimer) { fadeSeekPending = t; fadeSeekAtMs = Date.now(); }
      d.seekDeferred = true;
      return;
    }
    var nowMs = Date.now();
    if (fadeSeekPending != null && nowMs - fadeSeekAtMs > 1000) { fadeSeekPending = null; }
    if (seekingNow && nowMs - seekingAtMs > 2000) { seekingNow = false; }
    if (fadeSeekPending != null || seekingNow) return;
    if (want === 1 && (volNow == null || volNow < 0.999)) {
      if (seekedAtMs != null && Date.now() - seekedAtMs < 250) return;
      volRamp(v, 1, 300);
    } else if (want === 0 && volNow > 0.001) {
      volRamp(v, 0, 120);
    }
  }

  var lockState = null;
  var REBUFFER_GOAL_SEC = 2.0;
  /* pp29e: per-stream state must not survive a LOAD of another stream. After
   * the 10:35 / 10:36 fresh-stream re-LOADs the lock kept the old stream's
   * Shaka timeline (cached per Shaka instance: avail/newest/want frozen) and
   * segment-PDT map ("1.ts" etc. from the old stream), and errorMs read
   * -183 s / -249 s for minutes (edge-limited, reload loop). */
  var streamKey = null, streamResets = 0;
  function currentStreamKey() {
    try {
      var mi = playerManager && playerManager.getMediaInformation && playerManager.getMediaInformation();
      if (mi) return String(mi.contentUrl || mi.contentId || "");
    } catch (e) {}
    return null;
  }
  function resetPerStream(key) {
    streamKey = key; streamResets++;
    lockState = null;
    segPdt = {}; segPdtN = 0; segPdtLastMs = null;
    tlFor = null; tlObj = null; lastPe = null;
  }
  function rangesStr(rs) {
    if (!rs || !rs.length) return "-";
    return rs.slice(0, 3).map(function (r) { return r.start.toFixed(2) + "-" + r.end.toFixed(2); }).join(",");
  }
  function currentRebufferingGoal() { return REBUFFER_GOAL_SEC; }

  function catchUpCombined() {
    if (!combinedHlsMedia) return;
    applyCombinedPlayer();
    var v = combinedEl();
    try { watchPauseRequests(); attachPauseGuard(v); } catch (e) {}
    var head = (v && isFinite(v.currentTime)) ? v.currentTime : playheadSec();
    var sk0 = currentStreamKey();
    if (sk0 && sk0 !== streamKey) { if (streamKey === null) streamKey = sk0; else resetPerStream(sk0); }
    if (!lockState) lockState = window.CombinedCatchUp.newState();
    var c = window.PartySyncHouseClock;
    var hu = (c && c.ready && c.ready()) ? c.unixNow() : null;
    var ranges = combinedBufferedRanges(v);
    var sh = shakaPlayer();
    // Steer Shaka's playable end from the world-clock target before deciding.
    var fu0 = combinedFrameUnix(v);
    var tMedia = (hu != null && fu0 != null && isFinite(head) && houseLeadSecCfg > 0) ?
      head - (fu0 - window.CombinedCatchUp.targetUnix(hu, houseLeadSecCfg, acousticOffsetSec)) : null;
    var steer = steerPlayableEnd(sh, tMedia, ranges);
    var views = combinedSeekableViews();
    var seekable = combinedSeekableRange(views);
    var state = cafPlayerState();
    watchSegments();
    var cancelSeen = shakaCancelledSinceLastTick();
    var ed = elementDiag(v);
    var d = window.CombinedCatchUp.step(lockState, {
      wallMs: (window.performance && performance.now) ? performance.now() : Date.now(),
      playheadSec: head,
      frameUnix: combinedFrameUnix(v),
      utcNow: hu,
      houseLeadSec: houseLeadSecCfg,
      deviceDelaySec: acousticOffsetSec,
      buffered: ranges,
      seekable: seekable,
      playerState: state,
      rebufferingGoalSec: currentRebufferingGoal(),
      paused: ed.paused,
      cancelSeen: cancelSeen,
      shakaSeekEnd: views.shaka ? views.shaka.end : undefined,
      shakaBuffering: ed.shBuffering,
      bufferingTimeSec: ed.bufTime
    });
    if (d.action === "starting" && !v) d.action = "no-element";
    applyCatchUpRate(v, d.rate);
    if (d.play) d.playHow = playCombined(v);
    try { applyLockVolume(v, d); } catch (e) {}
    // pp29d: the lock found the target unreachable for 30 s (no buffered or
    // seekable window gets there): ask the Mac to re-LOAD this screen.
    if (d.action === "reload") { try { tellMac({ type: "combinedReload", reason: String(d.why || "unreachable target") }); } catch (e) {} }
    if (typeof d.seek === "number" && isFinite(d.seek) && !d.seekDeferred) {
      try { d.seekOut = seekCombined(d.seek); } catch (e) {}
    }
    if (!d.seekOut && fadeSeekOut) { d.seekOut = fadeSeekOut; fadeSeekOut = null; }
    d.volNow = volNow;
    d.pdtSrc = pdtSrcLast;
    d.clockSrc = (c && c.src) ? c.src() : "-";
    d.clockOffMs = (c && c.offsetSec && c.offsetSec() != null) ? c.offsetSec() * 1000 : null;
    try { d.shakaV = (window.shaka && window.shaka.Player && window.shaka.Player.version) || null; } catch (e) {}
    d.cancelSeen = cancelSeen;
    d.el = ed;
    d.views = views;
    d.bind = bindingOf(views);
    d.steer = steer;
    try { var cf = sh && sh.getConfiguration && sh.getConfiguration(); d.cfgDelay = cf && cf.manifest ? cf.manifest.defaultPresentationDelay : null; } catch (e) {}
    d.head = head;
    d.bufStr = rangesStr(ranges);
    d.skStr = seekable ? (seekable.start.toFixed(2) + "-" + seekable.end.toFixed(2)) : "-";
    d.state = state;
    d.nrec = netRecoverStatus();
    try { d.sameEl = (sh && typeof sh.getMediaElement === "function") ? (sh.getMediaElement() === v) : null; } catch (e) {}
    try { nlTick(head, ranges, seekable, fu0, state); } catch (e) {}
    reportCombinedSync(d.error, d.action, d);
  }

  // Playable buffer only. Shaka's getBufferedInfo().total is what the media
  // element can actually play (audio AND video); a union of the per-type
  // lists could claim media that has only one track. Element ranges otherwise.
  function combinedBufferedRanges(v) {
    var ranges = [];
    function push(start, end) {
      if (isFinite(start) && isFinite(end) && end > start) ranges.push({ start: start, end: end });
    }
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.getBufferedInfo === "function") {
        var info = sh.getBufferedInfo();
        var total = (info && info.total) || [];
        for (var j = 0; j < total.length; j++) if (total[j]) push(total[j].start, total[j].end);
      }
    } catch (e2) {}
    if (ranges.length) return ranges;
    try {
      if (v && v.buffered) {
        for (var i = 0; i < v.buffered.length; i++) push(v.buffered.start(i), v.buffered.end(i));
      }
    } catch (e) {}
    return ranges;
  }

  function reportCombinedFallback(reason) {
    if (!combinedHlsMedia || combinedFallbackSent) return;
    combinedFallbackSent = true;
    tellMac({ type: "combinedFallback", reason: String(reason || "hls error") });
  }

  /* pp28clock6: recover a network-class error inside the live window instead
   * of dropping this screen to WAV for the rest of the party. Recovered = new
   * media buffered (end grew ≥ 0.5 s) while CAF still holds the stream. If CAF
   * went IDLE on its own, the Mac's existing LOAD_FAILED path owns it. */
  var NET_RECOVER_WINDOW_MS = 10000, NET_RECOVER_EVERY_MS = 3000, NET_RECOVER_MAX_PER_MIN = 3;
  var netRec = null, netRecHist = [], netRecLast = null;
  function bufEndNow(v) {
    var r = combinedBufferedRanges(v);
    return r.length ? r[r.length - 1].end : null;
  }
  function netRecoverStatus() {
    var now = Date.now();
    if (netRec) return "on:" + netRec.code + ":a" + netRec.attempts + ":" + ((now - netRec.since) / 1000).toFixed(1) + "s" + (netRec.how ? ":" + netRec.how : "");
    if (netRecLast && now - netRecLast.at < 30000) return netRecLast.result + ":" + netRecLast.code + ":a" + netRecLast.attempts + ":" + netRecLast.sec.toFixed(1) + "s";
    return null;
  }
  function startNetRecover(code, reason) {
    var now = Date.now();
    if (netRec) { netRec.errors++; return; }
    netRecHist = netRecHist.filter(function (t) { return now - t < 60000; });
    if (netRecHist.length >= NET_RECOVER_MAX_PER_MIN) {
      netRecLast = { at: now, result: "limit", code: code, attempts: 0, sec: 0 };
      reportCombinedFallback(String(reason) + " (" + NET_RECOVER_MAX_PER_MIN + " recover windows in 60 s)");
      return;
    }
    netRecHist.push(now);
    var v = combinedEl();
    netRec = { since: now, code: code, reason: String(reason), attempts: 0, lastTry: -1e15, bufEnd0: bufEndNow(v), errors: 1, how: "" };
  }
  function netRecoverAttempt(v) {
    var how = [];
    var head = (v && isFinite(v.currentTime)) ? v.currentTime : null;
    try {
      var views = combinedSeekableViews();
      var sk = views.shaka || combinedSeekableRange(views);
      if (head != null && sk && isFinite(sk.start) && isFinite(sk.end) && sk.end > sk.start) {
        var c = window.PartySyncHouseClock;
        var hu = (c && c.ready && c.ready()) ? c.unixNow() : null;
        var fu = combinedFrameUnix(v);
        var t = (hu != null && fu != null && houseLeadSecCfg > 0) ?
          head - (fu - window.CombinedCatchUp.targetUnix(hu, houseLeadSecCfg, acousticOffsetSec)) : head;
        var lo = sk.start + 1.0, hi = sk.end - window.CombinedCatchUp.EDGE_MARGIN_SEC;
        if (hi >= lo) {
          t = Math.min(Math.max(t, lo), hi);
          if (Math.abs(t - head) >= 0.1) { seekCombined(t, "nrec"); how.push("seek"); }
        }
      }
    } catch (e) { how.push("seekErr"); }
    try {
      var sh = shakaPlayer();
      if (sh && typeof sh.retryStreaming === "function") { sh.retryStreaming(0.1); how.push("retry"); }
    } catch (e) { how.push("retryErr"); }
    try { playCombined(v); how.push("play"); } catch (e) {}
    return how.join("+");
  }
  function netRecoverTick() {
    if (!netRec) return;
    if (!combinedHlsMedia) { netRec = null; return; }
    var now = Date.now(), v = combinedEl();
    var state = cafPlayerState();
    var be = bufEndNow(v);
    var sec = (now - netRec.since) / 1000;
    if (state !== "idle" && be != null && netRec.bufEnd0 != null && be >= netRec.bufEnd0 + 0.5) {
      netRecLast = { at: now, result: "ok", code: netRec.code, attempts: netRec.attempts, sec: sec };
      netRec = null;
      return;
    }
    if (state === "idle") {
      // CAF unloaded the stream itself: the Mac's LOAD_FAILED path re-LOADs or steps down.
      netRecLast = { at: now, result: "idle", code: netRec.code, attempts: netRec.attempts, sec: sec };
      netRec = null;
      return;
    }
    if (now - netRec.since >= NET_RECOVER_WINDOW_MS) {
      var r = netRec;
      netRec = null;
      netRecLast = { at: now, result: "fail", code: r.code, attempts: r.attempts, sec: sec };
      reportCombinedFallback(r.reason + " (no new media in " + (NET_RECOVER_WINDOW_MS / 1000) + " s, " + r.attempts + " recover tries)");
      return;
    }
    if (now - netRec.lastTry < NET_RECOVER_EVERY_MS) return;
    netRec.lastTry = now;
    netRec.attempts++;
    netRec.how = netRecoverAttempt(v);
  }

  /* pp64: main-thread lateness. How late this 1 s tick ran (ms), the worst
   * since the last report (mtl=). Rising mtl with falling cbfps = the page's
   * main thread is starved; flat mtl = it is not. */
  var mtlLast = 0, mtlMax = 0;
  function mtlTake() { var m = mtlMax; mtlMax = 0; return Math.round(m); }
  setInterval(function () {
    var t = Date.now();
    if (mtlLast) { var late = t - mtlLast - 1000; if (late > mtlMax) mtlMax = late; }
    mtlLast = t;
    if (combinedHlsMedia) { netRecoverTick(); catchUpCombined(); }
  }, 1000);
  setInterval(function () { try { nlFlush(); } catch (e) {} }, 1000);

  try {
    playerManager.addEventListener(
      cast.framework.events.EventType.ERROR,
      function (ev) {
        if (!combinedHlsMedia) return;
        var d = ev && ev.detailedErrorCode != null ? ev.detailedErrorCode : "";
        var r = (ev && ev.error && (ev.error.message || ev.error.reason)) || d || "player error";
        /* PP33 BEGIN */
        // pp33: send the full error so the Mac log shows why (410 alone was a guess).
        try {
          var full = [];
          if (d !== "") full.push("detailed=" + d);
          if (ev && ev.reason) full.push("reason=" + ev.reason);
          if (ev && ev.error) {
            var er = ev.error;
            full.push("error=" + (typeof er === "string" ? er : JSON.stringify({ code: er.code, severity: er.severity, category: er.category, message: er.message, reason: er.reason, data: er.data && String(er.data).slice(0, 160) })));
          }
          if (full.length) r = String(r) + " [" + full.join(" ").slice(0, 400) + "]";
        } catch (e) {}
        /* PP33 END */
        var code = Number(d);
        if (d !== "" && isFinite(code) && code >= 300 && code < 400) { startNetRecover(code, r); return; }
        reportCombinedFallback(r);
      }
    );
  } catch (e) {}

  // pp13: the party WAV must never be paused, sought, stopped or skipped by anything on the device (touch
  // controls, a stray sender, a voice command). The Mac's WAV path only sends LOAD / PLAY / GET_STATUS.
  // Video (VideoParty) still gets PAUSE/SEEK from the Mac, so this only applies while the WAV plays.
  function partyWavPlaying() {
    try {
      const mi = playerManager.getMediaInformation();
      return !!(mi && String(mi.contentType || "").toLowerCase() === "audio/wav");
    } catch (e) { return false; }
  }

  function tellMac(body) {
    const senders = (context.getSenders && context.getSenders()) || [];
    const id = lastSenderId || (senders[0] && (senders[0].id || senders[0].senderId));
    if (!id) return;
    try { context.sendCustomMessage(NAMESPACE, id, Object.assign({ version: VERSION }, body)); } catch (e) {}
  }

  function refusal() {
    try {
      const m = cast.framework.messages;
      const err = new m.ErrorData(m.ErrorType.INVALID_REQUEST);
      if (m.ErrorReason && m.ErrorReason.NOT_SUPPORTED) err.reason = m.ErrorReason.NOT_SUPPORTED;
      return err;
    } catch (e) { return null; }
  }

  // pp13c: only types CAF's PlayerManager accepts. QUEUE_NEXT / QUEUE_PREV / QUEUE_SHUFFLE are in the
  // MessageType enum but setMessageInterceptor throws "Unknown message type" for them, which aborted this
  // script before context.start() → CAST_INIT_TIMEOUT on every device (pp13b, Nov 29 14:49). A failed
  // guard must never stop the receiver from starting, so each one is isolated.
  const GUARDED = ["PAUSE", "SEEK", "STOP", "SKIP_AD", "QUEUE_UPDATE", "QUEUE_INSERT", "QUEUE_REMOVE", "QUEUE_REORDER", "SET_PLAYBACK_RATE"];
  GUARDED.forEach(function (name) {
    const type = cast.framework.messages.MessageType[name];
    if (!type) return;
    try {
      playerManager.setMessageInterceptor(type, function (req) {
        if (!partyWavPlaying()) return req;
        tellMac({ type: "guard", what: "refused " + name, sender: String((req && req.senderId) || "") });
        return refusal();
      });
    } catch (e) {}
  });

  // Belt and braces: if the player still ends up PAUSED on the party WAV (a path that skips the message
  // pipeline), resume it at once. Buffering is a different state and is left to the framework.
  let resumedAt = 0;
  setInterval(function () {
    try {
      if (!partyWavPlaying()) return;
      const st = playerManager.getPlayerState && playerManager.getPlayerState();
      if (st !== "PAUSED") return;
      const now = Date.now();
      if (now - resumedAt < 2000) return;
      resumedAt = now;
      playerManager.play();
      tellMac({ type: "guard", what: "resumed a pause the Mac did not ask for" });
    } catch (e) {}
  }, 250);

/* PARTYGUARD pp29r BEGIN
 * Receiver self-shutdown. The registered loader starts CAF with disableIdleTimeout=true and
 * maxInactivity=3600 (CAF reads options once, at context.start()), so this versioned receiver
 * cannot switch them back. It closes itself instead, with CastReceiverContext.stop():
 *  1. {type:"partyEnd"} from the Mac on urn:x-cast:com.partysync.sync: the party is over, close in 4 s
 *     (the Mac's own STOP normally ends the app first; this is the backstop if that STOP is lost).
 *  2. No sender connected AND no message from the Mac for 90 s (both must hold): the Mac is gone
 *     (quit, crashed, network lost). Never fires while a sender is connected, and if the sender
 *     list cannot be read it does nothing.
 * Runs inside the receiver script where `context` is the CastReceiverContext. It never touches playback, sync, or LOAD handling. */
(function (ctx) {
  "use strict";
  var NS = "urn:x-cast:com.partysync.sync";
  var NO_SENDER_GRACE_MS = 90000;
  var PARTY_END_DELAY_MS = 4000;
  var POLL_MS = 5000;
  if (window.PartySyncGuardInstalled) return;
  window.PartySyncGuardInstalled = true;
  var lastMsgAt = Date.now();
  var emptySince = null;
  var closing = false;
  var endTimer = null;

  function senderCount() {
    try {
      var list = ctx.getSenders && ctx.getSenders();
      return list ? list.length : -1;
    } catch (e) { return -1; }
  }
  function say(why) {
    try { ctx.sendCustomMessage(NS, undefined, { type: "receiverClosing", why: why }); } catch (e) {}
  }
  function closeApp(why) {
    if (closing) return;
    closing = true;
    say(why);
    setTimeout(function () {
      try { ctx.stop(6); } catch (e) { try { ctx.stop(); } catch (e2) {} }
    }, 200);
  }
  function onMessage(e) {
    lastMsgAt = Date.now();
    var m = e && e.data;
    if (m && m.type === "partyEnd" && !endTimer) {
      endTimer = setTimeout(function () { closeApp("partyEnd"); }, PARTY_END_DELAY_MS);
    }
  }
  // The receiver's own onMessage calls this (one listener per namespace, so no second one is added).
  window.PartySyncGuard = { onMessage: onMessage };
  setInterval(function () {
    if (closing) return;
    var n = senderCount();
    if (n !== 0) { emptySince = null; return; }
    var now = Date.now();
    if (emptySince === null) { emptySince = now; return; }
    if (now - emptySince >= NO_SENDER_GRACE_MS && now - lastMsgAt >= NO_SENDER_GRACE_MS) closeApp("noSenders");
  }, POLL_MS);
})(context);
/* PARTYGUARD pp29r END */

  context.addCustomMessageListener(NAMESPACE, onMessage);

  function audioCaps() {
    const caps = {
      hasOutputLatency: false,
      hasOutputTimestamp: false,
      outputLatency: null,
      contextTime: null,
      performanceTime: null,
    };
    try {
      if (!audioCtx) {
        const AC = window.AudioContext || window.webkitAudioContext;
        if (AC) audioCtx = new AC();
      }
      if (audioCtx) {
        if (typeof audioCtx.outputLatency === "number" && isFinite(audioCtx.outputLatency) && audioCtx.outputLatency >= 0) {
          caps.hasOutputLatency = true;
          caps.outputLatency = audioCtx.outputLatency;
        }
        if (typeof audioCtx.getOutputTimestamp === "function") {
          caps.hasOutputTimestamp = true;
          const ts = audioCtx.getOutputTimestamp();
          if (ts) {
            if (isFinite(ts.contextTime)) caps.contextTime = ts.contextTime;
            if (isFinite(ts.performanceTime)) caps.performanceTime = ts.performanceTime;
          }
        }
      }
    } catch (e) {}
    return caps;
  }

  function playoutSnapshot() {
    const head = playheadSec();
    const caps = audioCaps();
    const latency = caps.hasOutputLatency ? caps.outputLatency : 0;
    const audibleStreamSec = Math.max(0, head - latency);
    const ntpReady = ntpOffset != null;
    const snap = {
      type: "playout",
      version: VERSION,
      streamId: streamId,
      playhead: head,
      outputLatency: caps.outputLatency,
      contextTime: caps.contextTime,
      performanceTime: caps.performanceTime,
      audibleStreamSec: audibleStreamSec,
      audibleUnix: ntpReady ? (nowUnix() - ntpOffset) : null,
      hasOutputLatency: caps.hasOutputLatency,
      hasOutputTimestamp: caps.hasOutputTimestamp,
      hasMediaCurrentTime: isFinite(head) && head > 0,
      ntpReady: ntpReady,
      deviceName: deviceName,
    };
    return snap;
  }

  setInterval(function () {
    const senders = (context.getSenders && context.getSenders()) || [];
    const id = lastSenderId || (senders[0] && (senders[0].id || senders[0].senderId));
    if (!id) return;
    try { context.sendCustomMessage(NAMESPACE, id, playoutSnapshot()); } catch (e) {}
  }, PLAYOUT_MS);

  const options = new cast.framework.CastReceiverOptions();
  options.playbackConfig = playbackConfig;
  options.customNamespaces = {};
  options.customNamespaces[NAMESPACE] = cast.framework.system.MessageType.JSON;
  options.maxInactivity = 3600;
  options.disableIdleTimeout = true;
  if (!window.PartySyncCastStarted) {
    window.PartySyncCastStarted = true;
    context.start(options);
  }

  // The loader already called context.start(). Boot+config often arrive
  // before this file is injected, so announce ourselves until config lands.
  function announceReady() {
    try {
      var senders = (context.getSenders && context.getSenders()) || [];
      if (!lastSenderId && senders[0]) lastSenderId = senders[0].id || senders[0].senderId;
    } catch (e) {}
    tellMac({ type: "receiverReady", version: VERSION, videoCaps: pp32VideoCaps() }); // PP32 HOOK
  }
  announceReady();
  var readyIv = setInterval(function () {
    if (window.PartySyncCombinedConfigured) { clearInterval(readyIv); return; }
    announceReady();
  }, 1000);
})();

