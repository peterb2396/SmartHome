/**
 * DialBridge — a wall dial (dial_node.ino, ESP32) on the node's i2c1
 * (shared core: src/core/Core.h)
 * ─────────────────────────────────────────────────────────────────
 * ── I2C dial bridge ───────────────────────────────────────────────
 * A wall dial (server/rs485-nodes/dial_node.ino, an ESP32 touch+rotary
 * display) is NOT a separate RS485 node; it's an I2C peer of THIS board,
 * relayed between RS485 and I2C without this board ever needing to
 * understand the dial payload's structure. CMD_POLL/CMD_REPORT (the
 * node's readings) and CMD_POLL_DIAL/CMD_DIAL_STATE (the dial) both
 * answer on the SAME bus address. The dial itself carries NO RS485 logic
 * at all and doesn't need to know this bus exists — see that file's own
 * header.
 *
 * CRITICAL, hard-won: the dial link does NOT share this board's I2C0 bus
 * (the BME680/SCD41 bus — ClimateSensors.h's climateSdaPin/SclPin) — it's on this
 * board's SEPARATE i2c1 peripheral (DIAL_I2C1_SDA_PIN/DIAL_I2C1_SCL_PIN),
 * with the dial as MASTER and this board as SLAVE — both the opposite of
 * an earlier revision of this file. Real production evidence: the dial
 * board's external "I2C" header (the one the RP2040 physically connects
 * to) turned out to be a tap directly onto the ESP32's OWN internal I2C
 * bus — the same one it already masters for its touch controller and
 * PCF8574 expander (see dial_node.ino's header) — not an isolated link.
 * Wiring this board onto it as a SECOND master, sharing GPIO4/5 with
 * BME680/SCD41 (the original design), created a genuine two-master
 * collision: fresh replacement hardware (new dial, new SCD41) reproduced
 * the exact same failure, a powered-off continuity check found no short
 * (a live master/master collision isn't a static short), and — the
 * decisive test — physically unplugging the dial alone restored the
 * SCD41 to immediately healthy, confirming the dial's mere electrical
 * presence, not its own address specifically, was corrupting the whole
 * shared bus. Splitting the dial link onto this board's independent
 * second I2C peripheral, with the ESP32 (which must stay sole master of
 * ITS OWN internal bus) now mastering this link too, removes the
 * collision entirely — this board's sensor bus (i2c0) and the dial link
 * (i2c1) are now fully separate hardware, nothing shared.
 *
 * Practically: this board is now an I2C SLAVE on i2c1 (Wire1), answering
 * whatever the dial's own polling loop asks — see onDialI2CReceive()/
 * onDialI2CRequest() below. It never initiates the dial exchange itself
 * anymore; it just publishes the latest RS485-pushed state for the dial
 * to read on its own schedule, and reports back whatever the dial most
 * recently wrote — same "serve the latest known value, never block"
 * pattern this file already uses for BME680/SCD41 readings.
 *
 * ── SCD41-on-the-dial-cable relay (real hardware config, not a fallback) ─
 * Some builds solder the SCD41 to the SAME wire pair as the dial link, to
 * avoid running extra conductors in the cable to the wall unit. Since that
 * pair sits on the ESP32's own already-mastered bus (see above), this
 * board can't master that SCD41 itself — and doesn't try: it isn't on
 * i2c0, so ClimateSensors' probe never finds it. Instead,
 * dial_node.ino masters the SCD41 directly (same bus it already owns) and
 * relays temp/humidity/CO2 back over the SAME i2c1 exchange, appended
 * after the original 8-byte reply (see DIAL_I2C_REPLY_LEN below) —
 * onDialI2CReceive() publishes those into Core.h's `readings` as
 * SOURCE_RELAY, the same readings ClimateSensors publishes a local read
 * into, so the REPORT doesn't know or care whether a reading came from
 * this board's own I2C0 or was relayed in from the dial over i2c1.
 *
 * ── Wiring ───────────────────────────────────────────────────────
 *   Dial   SDA/SCL                        → RP2040 GPIO 6 / GPIO 7 (i2c1 —
 *                                           a DIFFERENT peripheral from the
 *                                           I2C0 bus above, deliberately
 *                                           never shared with it) + same
 *                                           GND/5V rail as the sensors —
 *                                           see dial_node.ino's own wiring
 *                                           notes for its side of this same
 *                                           link. If this node's SCD41 is
 *                                           soldered to the SAME wire pair
 *                                           as the dial (a real, supported
 *                                           config — see this file's header,
 *                                           "SCD41-on-the-dial-cable
 *                                           relay"), there's nothing to set:
 *                                           the i2c0 probe just won't find
 *                                           it.
 * ── Spotify channel list ──────────────────────────────────────────
 * The dial's Spotify Channel screen lists every channel by name. The Pi
 * sends the list here (CMD_DIAL_CHANNEL, one frame per channel — see
 * rs485.js's pushDialChannels()); this module keeps it and reports the
 * version it holds in every DIAL_STATE reply (byte 8), so the Pi resends
 * only when it's out of date. The dial then reads one name per ~20ms
 * exchange from an optional block after the normal push: it asks for an
 * index in reply byte 21, and gets [CHANNEL_BLOCK_MAGIC][version][count]
 * [index][channelId][name 24B] back in push bytes 49-77.
 *
 * Both sides must agree on that longer exchange, every time: in slave mode
 * Wire1.write() waits for FIFO space, so writing more than the dial reads
 * would block this IRQ (core 1) for the Wire timeout on every 20ms poll —
 * a watchdog reboot loop. So this module advertises the block (push byte
 * 48 bit2) and only sends it when the dial's latest reply asked for it
 * (22 bytes, byte 21 != CHANNEL_BLOCK_NOT_WANTED); dial firmware from
 * before channels sends 21 bytes and keeps getting exactly 49.
 *
 * One per node — it owns i2c1 (Wire1). List it AFTER a ClimateSensors in
 * NODE_MODULES (see ClimateSensors.h). A motion edge from any
 * MotionSensor on the node (SIGNAL_WAKE) wakes the dial within ~20ms.
 */
#pragma once
#include "../core/Core.h"
#include <Wire.h>

// The dial link's OWN, separate I2C peripheral (i2c1/Wire1) — deliberately
// DIFFERENT pins from ClimateSensors' i2c0, on purpose: GPIO 4/5
// stay reserved as this board's general-purpose I2C0 bus (whatever gets
// added later — reed switches, relays, etc.), completely independent of
// the dial link, never shared or contended for.
//
// Real production evidence: an earlier CRC-mismatch storm was blamed on
// these exact pins, but the real cause turned out to be unrelated to the
// pin choice — the SCD41 was physically sharing the dial's own wire pair
// while this board's firmware still (wrongly, at the time) tried to
// master it locally too, over Wire/i2c0. See this file's header ("SCD41-
// on-the-dial-cable relay") for the actual fix — the pins themselves were
// never confirmed guilty.
int dialSdaPin = 6, dialSclPin = 7; // set by the DialBridge constructor

// ── I2C dial bridge — see this file's header ──────────────────────
// This board's OWN slave address on its i2c1 peripheral now (the dial is
// master — see this file's header on the role reversal), NOT an address
// on the I2C0/BME680/SCD41 bus, so no collision risk with 0x76/0x77/0x62
// regardless of value. Must still match dial_node.ino's own DIAL_I2C_ADDR
// constant exactly.
const uint8_t DIAL_I2C_ADDR = 0x42;
const uint8_t DIAL_PUSH_LEN = 48;  // must match rs485.js's POLL_DIAL payload size
const uint8_t DIAL_REPLY_LEN = 8;  // must match rs485.js's DIAL_STATE payload size — the RS485-facing frame, NEVER grows

// The i2c1 exchange carries more than the RS485 frame does — see this
// file's header ("SCD41-on-the-dial-cable relay"). Bytes 0-7 are IDENTICAL
// to the DIAL_REPLY_LEN layout above (so the first DIAL_REPLY_LEN bytes of
// dialReplyBuf can still be sent to the server completely unchanged);
// bytes 8-20 are new: sensorValid (1B: bit0 = SCD41 reading relayed this
// cycle is real) + tempF/humidity/co2 (float32 each). Must match
// dial_node.ino's own DIAL_I2C_REPLY_LEN and buildReply() byte layout
// exactly.
const uint8_t DIAL_I2C_REPLY_LEN = 21;

// Same idea as DIAL_I2C_REPLY_LEN above, mirrored for the OTHER direction:
// this board relays one extra, i2c1-ONLY byte after the DIAL_PUSH_LEN bytes
// that came from the Pi verbatim — bit0 = a motion edge (SIGNAL_WAKE, from a MotionSensor) was seen
// since the dial last asked; bit1 = a CMD_CHECK_OTA arrived from the Pi
// since the dial last asked (see that command's own header comment in
// rs485.js — tells the dial to check for a firmware update right now
// instead of waiting on its own multi-hour timer). Neither bit ever goes
// out over RS485 at all; both are purely local to this board<->dial link,
// specifically so each event reaches the dial within one i2c1 cycle
// (~20ms) instead of waiting on the Pi's own POLL_DIAL cadence — see
// onDialI2CRequest()/dial_node.ino's own DIAL_I2C_PUSH_LEN.
const uint8_t DIAL_I2C_PUSH_LEN = DIAL_PUSH_LEN + 1;

// The channel-list extension — see this file's header. Must match
// dial_node.ino's constants of the same names exactly.
const uint8_t DIAL_I2C_REPLY_LEN_CHANNELS = DIAL_I2C_REPLY_LEN + 1; // byte 21: requested index
const uint8_t CHANNEL_BLOCK_NOT_WANTED = 0xFE;   // byte 21: send the plain 49-byte push
const uint8_t CHANNEL_BLOCK_NO_NAME = 0xFF;      // byte 21: block wanted, no particular name
const uint8_t CHANNEL_BLOCK_MAGIC = 0xC7;
const uint8_t DIAL_MAX_CHANNELS = 32;            // sound.js's MAX_CHANNELS
const uint8_t DIAL_CHANNEL_NAME_LEN = 24;        // sound.js's MAX_CHANNEL_NAME_LEN
const uint8_t DIAL_I2C_PUSH_LEN_CHANNELS = DIAL_I2C_PUSH_LEN + 5 + DIAL_CHANNEL_NAME_LEN;
const uint8_t PUSH_FLAG_CHANNELS_SUPPORTED = 0x04; // push byte 48 bit2

struct DialState {
  // ── Dial bridge (i2c1, this board as SLAVE — see this file's header) ──
  // dialPushBuf: core 0 publishes the latest RS485-received POLL_DIAL
  // payload here for onDialI2CRequest() (core 1, IRQ context) to serve
  // whenever the dial's own master loop asks — never blocks either side
  // on the other. dialReplyBuf: the reverse direction, filled by
  // onDialI2CReceive() whenever the dial writes, read by core 0 to answer
  // the NEXT CMD_POLL_DIAL with whatever's most recently arrived (same
  // "serve latest known" tolerance as sensor readings, not a synchronous
  // round-trip).
  uint8_t dialPushBuf[DIAL_PUSH_LEN] = {0};
  uint8_t dialReplyBuf[DIAL_I2C_REPLY_LEN] = {0};
  unsigned long lastDialReceivedAtMs = 0;
  unsigned long dialPushesReceivedTotal = 0;

  // Set by CMD_CHECK_OTA (core 0, on RS485 receipt), consumed and cleared
  // by onDialI2CRequest() (core 1) on the dial's own next ~20ms poll — see
  // rs485.js's CHECK_OTA header comment for why this exists at all. A
  // one-shot pulse, like the SIGNAL_WAKE motion bit, not a level: the dial acts
  // on it once, not on every exchange until something clears it.
  bool otaCheckPending = false;

  bool relaying = false;           // the dial's last reply carried a valid SCD41 reading
  unsigned long relayDropouts = 0; // valid -> invalid transitions — see onDialI2CReceive()

  // From the dial's latest reply — see this file's header.
  bool channelBlockWanted = false;
  uint8_t requestedChannelIndex = CHANNEL_BLOCK_NO_NAME;
};
DialState dialState;

// The Pi's Spotify channel list (under sharedLock). Frames for a new
// version land in `staging`, and `live` is only replaced once every index
// has arrived — so the dial never reads a half-updated list, and the
// version reported to the Pi only ever means "complete".
struct DialChannelList {
  uint8_t version = 0; // 0 = nothing received since boot
  uint8_t count = 0;
  uint8_t ids[DIAL_MAX_CHANNELS] = {0};
  char names[DIAL_MAX_CHANNELS][DIAL_CHANNEL_NAME_LEN + 1] = {{0}};
};
DialChannelList liveChannels, stagingChannels;
uint32_t stagingReceived = 0; // bit per index of stagingChannels that's arrived

// ── Dial bridge i2c1 slave callbacks — see this file's header ──────
// Run from the Wire1 slave IRQ context, same convention dial_node.ino's
// own callbacks used back when IT was the slave — keep these fast, just
// copy bytes in/out of the shared buffers under sharedLock. Never touches
// RS485/sendFrame (core 1 still never does that), and never blocks
// waiting on core 0 — core 0 just reads whatever's here whenever its own
// RS485 cycle needs it, same tolerance as every other shared-state field.
void onDialI2CReceive(int numBytes) {
  if (numBytes < DIAL_I2C_REPLY_LEN) { while (Wire1.available()) Wire1.read(); return; }
  uint8_t buf[DIAL_I2C_REPLY_LEN];
  for (uint8_t i = 0; i < DIAL_I2C_REPLY_LEN; i++) buf[i] = Wire1.read();
  // Byte 21 only exists from dial firmware with channel support — see
  // this file's header for why its absence must mean "plain push".
  uint8_t channelRequest = numBytes >= DIAL_I2C_REPLY_LEN_CHANNELS ? Wire1.read() : CHANNEL_BLOCK_NOT_WANTED;
  while (Wire1.available()) Wire1.read(); // drain anything past what we expected

  // Bytes 8-20: the SCD41-on-the-dial-cable relay — see this file's header.
  // sensorValid mirrors ClimateSensors' existing "not ready yet is
  // NOT a failure" tolerance: only overwrite tempF/humidity/co2 when the
  // dial is actually relaying a fresh reading, otherwise leave whatever
  // was last known (and its staleness clock) exactly alone — the dial's
  // OWN readScd41() has already decided, via its own SCD41_READ_TIMEOUT_MS,
  // whether a run of "not ready yet" has gone on long enough to actually
  // mean failed; sensorValid=0 here is that verdict, not a per-cycle blip.
  //
  // Real production bug (2026-10-18): this used to have no `else` at all —
  // tempOk/humidityOk/co2Ok only ever got SET here, never cleared, so once
  // the dial's own chip stopped producing fresh readings (a failing SCD41,
  // same symptom the Attic node had locally), this board kept relaying the
  // frozen last-good values up to the Pi via buildAndSendReport() — which
  // only checks the *Ok flags, not how old lastGood*AtMs actually is — and
  // the Pi stamps its OWN receipt time on every report regardless, so a
  // dead sensor looked perpetually fresh the whole way up. Only a hard
  // power-cycle of the SCD41 ever cleared it (one real reading right after
  // chip reset, before going quiet again). Trusting the dial's verdict
  // directly here — no second timeout layer needed, it already waited.
  bool sensorValid = buf[8] & 0x01;
  float relayedTempF, relayedHumidity, relayedCo2;
  memcpy(&relayedTempF, buf + 9, 4);
  memcpy(&relayedHumidity, buf + 13, 4);
  memcpy(&relayedCo2, buf + 17, 4);

  unsigned long now = millis();
  critical_section_enter_blocking(&sharedLock);
  memcpy(dialState.dialReplyBuf, buf, DIAL_I2C_REPLY_LEN);
  dialState.channelBlockWanted = channelRequest != CHANNEL_BLOCK_NOT_WANTED;
  dialState.requestedChannelIndex = channelRequest;
  dialState.lastDialReceivedAtMs = now;
  dialState.dialPushesReceivedTotal++;
  bool wasRelaying = dialState.relaying;
  dialState.relaying = sensorValid;
  // Only counts as a dropout the first time after a run of good relays.
  // Its own counter, not ClimateSensors' fail streaks — a relayed dropout
  // says nothing about this board's own i2c0 (counting it there once fired
  // an i2c0 bus recovery every 2s forever, on a bus the chip isn't even on).
  if (wasRelaying && !sensorValid) dialState.relayDropouts++;
  critical_section_exit(&sharedLock);

  // SOURCE_RELAY: a chip on this board's own i2c0 (ClimateSensors) claims
  // the types it measures, and readings then ignore these — so a board
  // with its own SCD41 plus a dial that has none never has its readings
  // wiped by the dial's sensorValid=0 on every ~20ms exchange.
  if (sensorValid) {
    readings.set(SENSOR_TEMPERATURE, relayedTempF, SOURCE_RELAY);
    readings.set(SENSOR_HUMIDITY, relayedHumidity, SOURCE_RELAY);
    readings.set(SENSOR_CO2, relayedCo2, SOURCE_RELAY);
  } else if (wasRelaying) {
    readings.invalidate(SENSOR_TEMPERATURE, SOURCE_RELAY);
    readings.invalidate(SENSOR_HUMIDITY, SOURCE_RELAY);
    readings.invalidate(SENSOR_CO2, SOURCE_RELAY);
  }
}

void onDialI2CRequest() {
  uint8_t buf[DIAL_I2C_PUSH_LEN_CHANNELS];
  critical_section_enter_blocking(&sharedLock);
  memcpy(buf, dialState.dialPushBuf, DIAL_PUSH_LEN);
  // The channel block, only if the dial's latest reply asked for it — see
  // this file's header for why sending it unasked would hang this IRQ.
  bool withChannels = dialState.channelBlockWanted;
  if (withChannels) {
    uint8_t* block = buf + DIAL_I2C_PUSH_LEN;
    uint8_t index = dialState.requestedChannelIndex;
    bool hasName = index < liveChannels.count;
    block[0] = CHANNEL_BLOCK_MAGIC;
    block[1] = liveChannels.version;
    block[2] = liveChannels.count;
    block[3] = hasName ? index : CHANNEL_BLOCK_NO_NAME;
    block[4] = hasName ? liveChannels.ids[index] : 0;
    memset(block + 5, 0, DIAL_CHANNEL_NAME_LEN);
    if (hasName) memcpy(block + 5, liveChannels.names[index], strlen(liveChannels.names[index]));
  }
  // The one i2c1-only byte beyond the RS485-mirrored payload — see
  // DIAL_I2C_PUSH_LEN's own comment. Two independent one-shot bits, each
  // consumed (read + cleared) here, on whatever cadence the dial itself
  // polls at (~20ms) — pulses, not levels, so each fires exactly once per
  // trigger rather than re-firing on every exchange until something else
  // clears it. bit0: motion wake (SIGNAL_WAKE). bit1: CMD_CHECK_OTA
  // arrived — see that command's own header comment in rs485.js. bit2 is
  // a level, not a pulse: this firmware can send the channel block.
  bool ota = dialState.otaCheckPending;
  dialState.otaCheckPending = false;
  critical_section_exit(&sharedLock);
  buf[DIAL_PUSH_LEN] = (signals.take(SIGNAL_WAKE) ? 0x01 : 0x00) | (ota ? 0x02 : 0x00) | PUSH_FLAG_CHANNELS_SUPPORTED;
  Wire1.write(buf, withChannels ? DIAL_I2C_PUSH_LEN_CHANNELS : DIAL_I2C_PUSH_LEN);
}

class DialBridge : public Module {
 public:
  DialBridge(int sdaPin, int sclPin) { dialSdaPin = sdaPin; dialSclPin = sclPin; }
  uint8_t typeId() const override { return MODULE_DIAL_BRIDGE; }

  // This board is the i2c1 SLAVE — see this file's header for why it can't
  // share Wire/i2c0 with the sensors.
  void begin1() override {
    Wire1.setSDA(dialSdaPin);
    Wire1.setSCL(dialSclPin);
    Wire1.begin(DIAL_I2C_ADDR);
    Wire1.onReceive(onDialI2CReceive);
    Wire1.onRequest(onDialI2CRequest);
  }

  bool handleFrame(uint8_t cmd, uint8_t* payload, uint8_t len) override {
    if (cmd == CMD_POLL_DIAL) {
      // No synchronous exchange anymore — the dial is the I2C master now
      // (see this file's header), so core 0 can't request an on-demand
      // fresh answer from it. Publish this cycle's push for
      // onDialI2CRequest() to serve whenever the dial's own poll loop next
      // asks, and reply immediately with whatever it most recently wrote —
      // same "serve the latest known value" tolerance already used for
      // BME680/SCD41 readings, not a per-poll round trip.
      // Byte 8 (past the dial's own 8) is the channel list version held
      // here, so the Pi knows whether to resend it — see this file's header.
      if (len == DIAL_PUSH_LEN) {
        uint8_t reply[DIAL_REPLY_LEN + 1];
        critical_section_enter_blocking(&sharedLock);
        memcpy(dialState.dialPushBuf, payload, DIAL_PUSH_LEN);
        memcpy(reply, dialState.dialReplyBuf, DIAL_REPLY_LEN);
        reply[DIAL_REPLY_LEN] = liveChannels.version;
        critical_section_exit(&sharedLock);
        sendFrame(busAddress, CMD_DIAL_STATE, reply, sizeof(reply));
      }
      return true;
    }
    if (cmd == CMD_DIAL_CHANNEL) {
      if (len >= 4) storeChannel(payload, len);
      sendFrame(busAddress, CMD_ACK, nullptr, 0);
      return true;
    }
    if (cmd == CMD_CHECK_OTA) {
      critical_section_enter_blocking(&sharedLock);
      dialState.otaCheckPending = true;
      critical_section_exit(&sharedLock);
      sendFrame(busAddress, CMD_ACK, nullptr, 0);
      return true;
    }
    return false;
  }

  void printDiagnostics() override {
    DialState s;
    uint8_t listVersion, listCount;
    critical_section_enter_blocking(&sharedLock);
    s = dialState;
    listVersion = liveChannels.version;
    listCount = liveChannels.count;
    critical_section_exit(&sharedLock);
    unsigned long now = millis();
    diagPrint("[RS485 Node] diag: dial(pushesFromEsp32=%lu lastRecvAgoMs=%lu relaying=%d relayDropouts=%lu otaCheckPending=%d channels=%u v%u)",
      s.dialPushesReceivedTotal, s.lastDialReceivedAtMs ? now - s.lastDialReceivedAtMs : 0, s.relaying, s.relayDropouts, s.otaCheckPending,
      listCount, listVersion);
  }

 private:
  // One CMD_DIAL_CHANNEL frame: [version][count][index][channelId][name...].
  // Core 0. See DialChannelList's comment for the staging/commit rule.
  static void storeChannel(uint8_t* payload, uint8_t len) {
    uint8_t version = payload[0];
    uint8_t count = payload[1] < DIAL_MAX_CHANNELS ? payload[1] : DIAL_MAX_CHANNELS;
    uint8_t index = payload[2];
    critical_section_enter_blocking(&sharedLock);
    if (version != stagingChannels.version || count != stagingChannels.count) {
      stagingChannels = DialChannelList();
      stagingChannels.version = version;
      stagingChannels.count = count;
      stagingReceived = 0;
    }
    if (count > 0 && index < count) {
      uint8_t nameLen = len - 4 < DIAL_CHANNEL_NAME_LEN ? len - 4 : DIAL_CHANNEL_NAME_LEN;
      stagingChannels.ids[index] = payload[3];
      memcpy(stagingChannels.names[index], payload + 4, nameLen);
      stagingChannels.names[index][nameLen] = '\0';
      stagingReceived |= 1u << index;
    }
    uint32_t all = count >= 32 ? 0xFFFFFFFFu : ((1u << count) - 1);
    if ((stagingReceived & all) == all) liveChannels = stagingChannels;
    critical_section_exit(&sharedLock);
  }
};
