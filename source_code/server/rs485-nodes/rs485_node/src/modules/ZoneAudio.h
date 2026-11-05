/**
 * ZoneAudio — one room's speaker-amp input switching (shared core:
 * src/core/Core.h). Its own board today (src/nodes/zone_audio.h, sound zone
 * set in the Console), but any node could carry it.
 * ─────────────────────────────────────────────────────────────────
 * NOT YET BUILT/TESTED — no zone amp/audio-switching hardware exists yet
 * (matches the state server/services/sound.js and spotify.js already
 * document for the rest of the sound system). Part numbers referenced
 * below (CD4066, LM393) match the hardware BOM doc — see that doc
 * for full wiring/datasheet-level detail; this file just needs the
 * GPIO/I2C control lines to land right.
 *
 * ── What this role is, and isn't ─────────────────────────────────
 * One of these drives ONE room's speakers, with 2 audio inputs wired in
 * and 3 priority TIERS: announcement (highest) > override1/TV (mid) >
 * Spotify (lowest). THE PRIORITY DECISION HAPPENS ENTIRELY ON THIS BOARD,
 * in loop0(), every cycle — never gated on an RS485 poll
 * arriving. That's the whole point: unplug the Pi, keep watching TV, audio
 * switches instantly. The announcement tier is the one exception to
 * "decided entirely locally" — see below.
 *
 * Only ONE of the two physical inputs is actually local to this room:
 * override1 (the TV). The OTHER input (labeled "shared" throughout) is
 * the Pi's own line-out, distributed to every zone node on the same
 * physical bus (see the hardware BOM doc) — it carries EITHER Spotify OR
 * an announcement, never both at once (same "one stream" limit
 * spotify.js's header documents for Spotify alone), so this node can't
 * tell which one it means just from the audio — the master tells it via
 * two independent flags:
 *   - spotifyEnabled: the shared input counts as tier-0 (loses to
 *     override1) — cached locally and reused if the bus goes quiet, so a
 *     stale cache is the only thing that degrades (Spotify plays or
 *     doesn't when it shouldn't/should — never affects override1)
 *   - announcementActive: the shared input counts as tier-2 (wins over
 *     everything) — same caching behavior. This is how "announce to
 *     specific zones" works: targeting a zone is nothing more than the
 *     master setting this flag for it and not for others (see
 *     server/services/sound.js's setAnnouncementTargets()) — this board
 *     doesn't know or care that it's part of a multi-zone announcement,
 *     it just sees its own flag.
 * RS485 traffic to/from this node otherwise only reports back which
 * input is CURRENTLY actually selected, purely for the web app / a wall
 * dial to display.
 *
 * No volume control, by design: both inputs pass straight through at line
 * level, so loudness is set at the source — the Spotify app for music, the
 * TV's own remote for the TV (see server/services/sound.js's header).
 * That leaves no I2C here at all: everything is plain GPIO on core 0.
 *
 * ── Hardware per node ───────────────────────────────────────────
 *   LM2596 buck converter off the shared bus 24V feed — same as every
 *     other node (this is the LOW-VOLTAGE LOGIC supply only — the power
 *     amp stage downstream of this board has its own, separate, much
 *     larger 24V supply; see the hardware BOM doc for why those must NOT
 *     share a rail)
 *   Override1 (TV) presence-detect front end: precision rectifier
 *     (1N4148 pair) + RC low-pass + LM393 comparator against a threshold
 *     set by a trimpot (levels vary source to source — needs field
 *     adjustment, not a fixed resistor value) → clean digital HIGH/LOW
 *     into OVERRIDE1_DETECT_PIN
 *   Audio switching: CD4066 quad bilateral switch, 2 of its 4 switches
 *     used per stereo channel (one per source) — AUDIO_SELECT_LOCAL_PIN
 *     and AUDIO_SELECT_SHARED_PIN drive which source reaches the amp
 *     input; NEVER both high at once (signal contention) — see
 *     applyAudioRouting() below, which already enforces that
 *   Amp mute: most Class-D amp boards (e.g. TPA3116-based) expose a
 *     MUTE/SD pin — drive it from AMP_MUTE_PIN so "off" is real silence,
 *     not a floating amp input picking up noise
 *
 * ── Wiring — pins are the constructor's, see src/nodes/zone_audio.h ──
 *   Override1 (TV) presence-detect, audio select local (TV), audio select
 *   shared (Pi bus), amp mute/shutdown
 *
 * ── Protocol (server/services/rs485.js's header is the authoritative spec) ─
 * POLL_ZONE_AUDIO (0x05, master→node, 1B): [flags 1B: bit0 spotifyEnabled,
 * bit1 announcementActive].
 * ZONE_AUDIO_STATE (0x85, node→master reply, 1B): [activeSource 1B:
 * 0=off,1=spotify,2=override1,3=override2 — "override2" here means "the
 * shared input, at announcement priority," not a second physical input]
 * — always this node's current locally-decided value, computed
 * independent of this poll.
 */

#pragma once
#include "../core/Core.h"

const uint8_t SOURCE_OFF = 0, SOURCE_SPOTIFY = 1, SOURCE_OVERRIDE1 = 2, SOURCE_ANNOUNCEMENT = 3;

class ZoneAudio : public Module {
 public:
  ZoneAudio(int detectPin, int selectLocalPin, int selectSharedPin, int ampMutePin)
    : detectPin_(detectPin), selectLocalPin_(selectLocalPin), selectSharedPin_(selectSharedPin),
      ampMutePin_(ampMutePin) {}
  uint8_t typeId() const override { return MODULE_ZONE_AUDIO; }

  void begin0() override {
    pinMode(detectPin_, INPUT);
    pinMode(selectLocalPin_, OUTPUT);
    pinMode(selectSharedPin_, OUTPUT);
    pinMode(ampMutePin_, OUTPUT);
    digitalWrite(selectLocalPin_, LOW);
    digitalWrite(selectSharedPin_, LOW);
    digitalWrite(ampMutePin_, HIGH); // muted until the first real decision is applied — HIGH = muted, matches most TPA3116 boards' SD/MUTE convention, confirm against your board
  }

  void loop0() override {
    updateActiveSource(); // every iteration — the local decision never waits on the bus
  }

  bool handleFrame(uint8_t cmd, uint8_t* payload, uint8_t len) override {
    if (cmd != CMD_POLL_ZONE_AUDIO || len < 1) return false;
    spotifyEnabled_ = payload[0] & 0x01;
    announcementActive_ = payload[0] & 0x02;
    // Reply with whatever updateActiveSource() already decided in the main
    // loop — not recomputed here, this poll doesn't drive the decision, it
    // only reads it.
    uint8_t state[1] = { activeSource_ };
    sendFrame(busAddress, CMD_ZONE_AUDIO_STATE, state, 1);
    return true;
  }

 private:
  int detectPin_, selectLocalPin_, selectSharedPin_, ampMutePin_;

  // Cached from the master's last POLL_ZONE_AUDIO — reused as-is if the bus
  // goes quiet, per this file's header comment. Core 0 only.
  bool spotifyEnabled_ = false;
  bool announcementActive_ = false;

  // The node's own current decision — recomputed every loop0(), never
  // waits on a poll. What ZONE_AUDIO_STATE replies with.
  uint8_t activeSource_ = SOURCE_OFF;

  // ── Local priority decision — the whole point of this module, runs every
  // loop() regardless of RS485 activity ─────────────────────────────
  void updateActiveSource() {
    bool override1Present = digitalRead(detectPin_) == HIGH;
    if (announcementActive_) activeSource_ = SOURCE_ANNOUNCEMENT; // wins even over override1 — see this file's header
    else if (override1Present) activeSource_ = SOURCE_OVERRIDE1;
    else if (spotifyEnabled_) activeSource_ = SOURCE_SPOTIFY;
    else activeSource_ = SOURCE_OFF;
    applyAudioRouting(activeSource_);
  }

  // Drives the CD4066 selector + amp mute for the current decision. Called
  // every loop() iteration; the digitalWrite() calls are cheap and
  // idempotent-safe to repeat.
  void applyAudioRouting(uint8_t source) {
    bool useShared = (source == SOURCE_SPOTIFY || source == SOURCE_ANNOUNCEMENT);
    bool useLocal  = (source == SOURCE_OVERRIDE1);

    // Break-before-make: always drop both selects before asserting the new
    // one, so there's never a moment with both switches closed (the two
    // sources' outputs would briefly fight each other otherwise).
    digitalWrite(selectLocalPin_, LOW);
    digitalWrite(selectSharedPin_, LOW);
    if (useLocal) digitalWrite(selectLocalPin_, HIGH);
    else if (useShared) digitalWrite(selectSharedPin_, HIGH);

    digitalWrite(ampMutePin_, source == SOURCE_OFF ? HIGH : LOW);
  }
};
