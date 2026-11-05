/**
 * RS485 node core — what EVERY RP2040 node on the bus inherits
 * ─────────────────────────────────────────────────────────────────
 * Each board is its own node with its own hardware and code; this is only
 * the part they all share. Layout of the sketch (open rs485_node.ino):
 *
 *   rs485_node.ino     ONE line picks which node this board is
 *   src/core/          this file + Runtime.h — RS485 framing/CRC, address
 *                      assignment + EEPROM, discovery, the GET_LOG debug
 *                      relay, remote firmware update, boot/reset
 *                      diagnostics, the two-core watchdog, and the Module
 *                      interface below
 *   src/modules/       devices more than one node can have (climate
 *                      sensors, wall dial bridge, PIR, lint light, zone
 *                      audio...). Each is a self-contained Module: its own
 *                      pins (passed in by the node), state, local logic,
 *                      and the Pi commands it answers
 *   src/nodes/         one file per board: which modules it has, on which
 *                      pins, plus anything only that board does (a Module
 *                      subclass right in the node file). Something a
 *                      second node needs moves to src/modules/
 * A node compiles only the modules it includes — nothing unused rides
 * along, and no device's code exists in more than one place.
 *
 * ── Adding things ──────────────────────────────────────────────────
 *   New node:   a src/nodes/<name>.h (copy the closest one) with a new
 *               NODE_IDENTITY id from the list below, plus the same id in
 *               server/services/rs485.js's NODE_ROLES.
 *   New device: a Module subclass (in the node file, or src/modules/ if
 *               shared) and, if the Pi talks to it, a new command pair
 *               below plus a matching poll in rs485.js. Local-only devices
 *               (a light following a reed switch, say) need no protocol
 *               at all — loop0() handles them.
 *
 * ── The bus never collides ─────────────────────────────────────────
 * Every byte on the bus is either the Pi's request or the one node it
 * addressed answering it, and the Pi runs exactly one exchange at a time
 * (rs485.js's acquireBusLock()). A node never transmits on its own — even
 * an unconfigured one: it announces only in answer to the Pi's DISCOVER,
 * in a random slot of the window the Pi holds the bus open for (see
 * Runtime.h). So "talking back to the Pi" means a module latches what
 * happened (a motion edge, a button press) and reports it in the reply to
 * its next poll; anything that has to happen instantly is handled locally
 * in loop0()/loop1() and only reported afterwards.
 *
 * Bus address is assigned by the master (see ASSIGN in rs485.js) and
 * persisted to flash-emulated EEPROM — it survives power cycles. A node
 * ships with no address (0x00) and announces itself (see "Discovery" above)
 * until configured from the Console's "New Nodes" panel.
 *
 * ── Remote firmware update (see rs485.js's header for the wire protocol) ─
 * The Pi has no USB wire to a deployed node — only this RS485 pair — so a
 * pushed image arrives in small chunks over the SAME bus normal polling
 * uses, via Updater.h (arduino-pico's port of the ESP32/ESP8266 Update
 * library): it writes into an INACTIVE flash partition and only marks it
 * bootable after a clean finish, so an interrupted/corrupt push leaves
 * this board running its OLD firmware, not bricked. That safety only
 * holds if this exact sketch was compiled with an OTA-enabled "Flash
 * Size" option under Arduino IDE's Tools menu (RP2040 boards package) —
 * REQUIRED, one-time, per node, via USB, before remote updates can ever
 * work on it; a build without one just has no second partition to
 * receive into. UNVERIFIED against real hardware — confirm Updater.h's
 * exact API against your installed arduino-pico core version. Firmware
 * update handling stays entirely on core 0 (see the multicore section
 * below) — it's RS485-triggered and never touches I2C.
 *
 * Every image carries its node as a plain string (NODE_IDENTITY's
 * "SMARTHOME_NODE_ROLE=<name>"), and the server refuses to push one onto a
 * board that announced a different node — the kitchen build pushed onto
 * the office board would otherwise quietly turn it into a kitchen board
 * (see server/services/firmwareUpdate.js).
 *
 * ── Debug log relay (GET_LOG) ─────────────────────────────────────
 * logLine() (below) both Serial.prints (useful on the bench, unchanged)
 * and queues into a small ring buffer that GET_LOG drains one line per
 * poll — so field debug output (BME680/SCD41 not found, dial I2C errors,
 * etc.) shows up in the Console's log Terminal panel with no USB cable,
 * tagged by node name. Slow/round-robin on the master's side — debug
 * convenience riding along on production bus time, not control traffic.
 * Callable from either core (both log real events) — the ring buffer
 * itself is guarded by logLock since core 0 and core 1 can both call
 * logLine() concurrently; Serial.println() itself is NOT additionally
 * locked, so two near-simultaneous prints from both cores could in
 * principle interleave into one garbled line on the Serial Monitor — a
 * cosmetic risk only, not worth a second lock for.
 *
 * ── The hang, and why every node is split across both RP2040 cores ──
 * Real production evidence (basement node, 2026-08-15 23:14, and again
 * 2026-08-23 with full diagnostics running): a perfectly clean REPORT
 * arrives, then the NEXT poll gets zero bytes back — not garbled, not
 * partial, total silence — until physically power-cycled. The 2026-08-23
 * capture ran printDiagnostics() every cycle right up to the failure: EVERY
 * counter (CRC failures, resync drops, frame stalls, sensor failure
 * counts, free heap, loop-iteration gap) was completely flat and healthy
 * for 80+ minutes, then simply stopped mid-cycle with no warning in any of
 * them — and `bootCount`/`watchdogRebootCount` never advanced afterward,
 * confirming the hardware watchdog armed below did NOT recover this hang.
 * That rules out a gradual leak/slowdown and confirms the original theory:
 * a real, instantaneous, unrecoverable hang inside a blocking I2C call
 * (bme.performReading() / scd41.readMeasurement() — Wire transactions with
 * no timeout, a known RP2040 I2C peripheral failure mode on a glitched
 * bus) — AND that a single shared watchdog pet from inside the very same
 * loop() that hangs isn't a reliable enough backstop on its own.
 *
 * The fix: everything that touches I2C (BME680, SCD41, the dial bridge)
 * now runs exclusively on CORE 1, in setup1()/loop1(). CORE 0 keeps
 * setup()/loop() and owns everything RS485 (pollSerial/handleFrame/
 * sendFrame) plus EEPROM and firmware update — none of which ever call
 * into Wire. The two cores share a small struct (`shared`, guarded by
 * `sharedLock`, a pico-sdk critical_section_t — a real cross-core spinlock,
 * not just a flag) holding the latest sensor readings, diagnostics, and a
 * "core 1 is still alive" heartbeat. Core 0 never blocks on I2C to build a
 * REPORT — it just reads whatever core 1 last published, however many
 * milliseconds old that is (see printDiagnostics()'s staleMs fields). If
 * core 1 ever wedges inside a hung transaction, core 0 keeps answering
 * every RS485 poll with the last-known-good values (marked increasingly
 * stale) and keeps petting the watchdog for up to CORE1_STALL_THRESHOLD_MS
 * — then deliberately STOPS petting it, letting the same hardware watchdog
 * force a full reboot (the only thing that can actually clear a wedged I2C
 * peripheral) within a few more seconds. Net effect: a transient I2C
 * glitch (the common case) no longer takes the whole node offline at all —
 * RS485 never even hiccups — and a genuine unrecoverable wedge still
 * self-heals in single-digit seconds instead of "until physically
 * power-cycled," with printDiagnostics() now also surfacing core 1's own
 * heartbeat age so a repeat of this exact failure is unambiguous in the
 * log instead of a mystery.
 *
 * The dial bridge no longer uses the inter-core FIFO at all — see this
 * file's "I2C dial bridge" section above for the real reason (this board
 * is now an i2c1 SLAVE, not a master doing an on-demand exchange), and
 * onDialI2CReceive()/onDialI2CRequest() for how core 1 publishes/consumes
 * that state under sharedLock instead, same "serve latest known value"
 * pattern as everything else in `shared`.
 *
 * UNVERIFIED AGAINST REAL HARDWARE, flagging clearly per this file's own
 * convention: this relies on arduino-pico's documented core-1-starts-
 * after-core-0's-setup()-returns ordering so critical_section_init()
 * below is guaranteed to run before core 1 ever touches the lock —
 * confirm this still holds on your installed core version before trusting
 * it blind.
 *
 *
 * Every node follows the same split — core 1 owns I2C, core 0 owns RS485
 * — and the same watchdog: core 0 pets it only while core1HeartbeatMs
 * (this file, written by loop1() before any module runs) keeps
 * advancing. A node with no I2C at all (laundry) just idles core 1.
 */
#pragma once

#include <Arduino.h>
#include <EEPROM.h>
#include <Updater.h>
#include <stdarg.h>
#include "pico/unique_id.h"
#include "hardware/watchdog.h"      // watchdog_caused_reboot() — see the boot diagnostics in Runtime.h
#include "hardware/uart.h"          // takeRxErrors()
#include "hardware/structs/vreg_and_chip_reset.h" // CHIP_RESET — see logBootDiagnostics()
#include "pico/critical_section.h"  // cross-core locks — see this file's header

// ── Core config — every node ──────────────────────────────────────
const int RS485_DE_RE_PIN = 2;
const unsigned long BAUD_RATE = 9600;
const unsigned long ANNOUNCE_INTERVAL_MS = 5000;  // fallback only — see DISCOVER_FALLBACK_MS in Runtime.h
const unsigned long EEPROM_SIZE = 8;
const int EEPROM_ADDR_BYTE = 0;             // where the assigned bus address lives
const int EEPROM_BOOT_COUNT_BYTE = 1;       // wraps at 255 — see logBootDiagnostics()
const int EEPROM_WDT_REBOOT_COUNT_BYTE = 2; // wraps at 255 — count of boots caused by the watchdog specifically
const int EEPROM_ROLE_BYTE = 3;             // which node id this EEPROM belongs to — see loadAddressFromEEPROM()

// See this file's header for the full story. 8000 is close to
// arduino-pico's hardware ceiling (~8388ms, a 24-bit counter).
const unsigned long WATCHDOG_TIMEOUT_MS = 8000;

// How long core 0 tolerates core 1 going quiet (no heartbeat update)
// before it deliberately stops petting the watchdog. Generous relative to
// a normal read cycle (BME680+SCD41 together normally finish in well under
// a second, and the heartbeat updates every loop1() iteration, more often
// than that) — this should only ever actually trip during a genuine wedge,
// never a slow-but-fine cycle. Kept below WATCHDOG_TIMEOUT_MS so the
// timeline is: core 1 wedges -> ~5s later core 0 stops petting -> ~8s after
// the LAST pet the chip reboots -> single-digit-second total recovery,
// vs. the "until physically power-cycled" this replaces.
const unsigned long CORE1_STALL_THRESHOLD_MS = 5000;

// Grace period after core 0's own boot before the check above is enforced
// at all — covers the window before core 1 has even had a chance to run
// setup1() once (for a room with sensors: Wire.begin(), bme.begin(),
// scd41.begin()+startPeriodicMeasurement()), which could plausibly take a
// second or two on its own.
const unsigned long CORE0_BOOT_GRACE_MS = 8000;

// ── Protocol constants — MUST match server/services/rs485.js ─────
const uint8_t SYNC = 0xAA;
const uint8_t CMD_POLL = 0x01;
const uint8_t CMD_ASSIGN = 0x02;
const uint8_t CMD_SET_RELAY = 0x03;
const uint8_t CMD_POLL_DIAL = 0x04;
const uint8_t CMD_POLL_ZONE_AUDIO = 0x05;
const uint8_t CMD_FW_BEGIN = 0x06;
const uint8_t CMD_FW_CHUNK = 0x07;
const uint8_t CMD_FW_END = 0x08;
const uint8_t CMD_GET_LOG = 0x09;
const uint8_t CMD_CHECK_OTA = 0x0A; // see rs485.js's header for the full reasoning
const uint8_t CMD_POLL_LAUNDRY = 0x0B;
const uint8_t CMD_DISCOVER = 0x0C;      // broadcast — see Runtime.h's discovery section
const uint8_t CMD_DIAL_CHANNEL = 0x0D;  // one Spotify channel name for a dial — see DialBridge.h
const uint8_t CMD_ANNOUNCE = 0x81;
const uint8_t CMD_REPORT = 0x82;
const uint8_t CMD_ACK = 0x83;
const uint8_t CMD_DIAL_STATE = 0x84;
const uint8_t CMD_ZONE_AUDIO_STATE = 0x85;
const uint8_t CMD_FW_ACK = 0x86;
const uint8_t CMD_LOG_LINE = 0x87;
const uint8_t CMD_LAUNDRY_STATE = 0x88;
const uint8_t MAX_PAYLOAD_LEN = 60; // largest real payload today is POLL_DIAL's 48B (grew from 27B for the Clock/weather screen redesign) — matches rs485.js's MAX_PAYLOAD_LEN

// ANNOUNCE capability byte — informational; the node id and module list
// after it are what the server acts on.
const uint8_t CAP_BASE = 0x01;
const uint8_t CAP_SCD41 = 0x02;

// ── Node ids — the one list, so two nodes can never share one ─────────
// Goes out in every ANNOUNCE and is stamped into EEPROM_ROLE_BYTE. Never
// renumber one; MUST match server/services/rs485.js's NODE_ROLES.
const uint8_t ROLE_KITCHEN = 1, ROLE_GREAT_ROOM = 2, ROLE_DINING_ROOM = 3, ROLE_LAUNDRY_ROOM = 4,
  ROLE_BEDROOM_1 = 5, ROLE_BEDROOM_2 = 6, ROLE_PRIMARY_SUITE = 7, ROLE_FOYER = 8,
  ROLE_LOUNGE = 9, ROLE_OFFICE = 10, ROLE_ATTIC = 11,
  ROLE_ZONE_AUDIO = 32; // not a room — a speaker-amp board, any room (src/nodes/zone_audio.h)

// Every node file opens with this. The marker is embedded verbatim in the
// .bin — see the remote firmware update section above.
#define NODE_IDENTITY(id, name) \
  const uint8_t NODE_ROLE_ID = id; \
  const char NODE_ROLE_MARKER[] = "SMARTHOME_NODE_ROLE=" name;

uint8_t busAddress = 0x00; // 0x00 = unconfigured — core 0 only
uint8_t uniqueId[8];
unsigned long lastAnnounce = 0;

critical_section_t sharedLock; // guards cross-core core/module state — never held while calling readings or signals (they lock themselves)
critical_section_t logLock; // guards logBuffer/logHead/logCount only — see logLine()/popLogLine()

// ── Core 1 liveness (under sharedLock) — see loop() / loop1() ─────────
unsigned long core1HeartbeatMs = 0; // core 1's own millis(), updated every loop1() iteration — see loop()
// Core 1's OWN measurement of its longest iteration-to-iteration gap —
// see loop1(). Exists specifically to answer "is core 1 itself actually
// getting slower over days of uptime, or is core1HeartbeatAgoMs's slow
// climb (seen in the field) just sampling bias from core 0 occasionally
// catching core 1 mid-sensor-read?" Since SENSOR_READ_INTERVAL_MS
// (2000ms) divides POLL_INTERVAL_MS (10000ms, rs485.js) exactly, core
// 0's ~10s report cadence and core 1's ~2s read cadence can drift in and
// out of phase against each other over long uptimes — core0's OWN
// sampled "how long ago" number can slowly walk toward the worst-case
// moment in that cycle (right as a read begins) without core 1 having
// gotten any slower at all. This field is measured directly ON core 1,
// with no external sampling involved, so it tells the two apart for
// real: it should stay pinned at whatever readSensorsOnCore1() actually
// takes (see lastBmeReadMs/lastScd41ReadMs) if core 1 is healthy, and
// only genuinely climb over time if core 1 itself is slowing down.
unsigned long maxLoop1GapMs = 0;

// ── Diagnostics owned by core 0 (RS485-side counters) ───────────────
uint8_t bootCount = 0;           // persisted — see logBootDiagnostics()
uint8_t watchdogRebootCount = 0; // persisted — see logBootDiagnostics()
bool lastRebootWasWatchdog = false;
uint8_t roleChangedFrom = 0;     // set by loadAddressFromEEPROM(), logged by logBootDiagnostics(); 0 = same node as last boot (0xFF = none recorded)

unsigned long framesToUs = 0;      // valid frames addressed to this board, any command
unsigned long lastFrameToUsAt = 0; // millis() of the last one
unsigned long crcFailures = 0;     // frames with a bad checksum (pollSerial())
unsigned long resyncDrops = 0;     // bytes dropped while resyncing on SYNC (pollSerial())
unsigned long frameStalls = 0;     // partial frames abandoned after FRAME_STALL_MS
unsigned long maxLoopGapMs = 0;    // longest gap ever seen between two loop() iterations
unsigned long lastLoopAt = 0;
unsigned long bootAtMs = 0;        // millis() at the top of setup() — see CORE0_BOOT_GRACE_MS
// Bench visibility for the RS485 link itself, printed by printBusStatus() —
// so you can tell from USB serial alone whether this node is transmitting
// (announcesSent) and whether its receive path sees the bus at all
// (rxBytesTotal climbs whenever the Pi talks to ANY node, not just this one).
unsigned long announcesSent = 0;
unsigned long rxBytesTotal = 0;
unsigned long validFramesSeen = 0;  // CRC-good frames on the bus, any address
unsigned long lastBusStatusAt = 0;
const unsigned long BUS_STATUS_INTERVAL_MS = 5000;
unsigned long pollsReceived = 0;   // CMD_POLL frames addressed to us
unsigned long reportsSent = 0;     // REPORTs sent
unsigned long lastPollAt = 0;      // millis() of the last CMD_POLL addressed to us
unsigned long lastPollGapMs = 0;   // elapsed time between the two most recent polls — see Runtime.h's handleFrame()

// ── CRC8 (poly 0x07) — must match crc8() in rs485.js ──────────────
uint8_t crc8(const uint8_t* data, size_t len) {
  uint8_t crc = 0;
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int b = 0; b < 8; b++) {
      crc = (crc & 0x80) ? ((crc << 1) ^ 0x07) : (crc << 1);
    }
  }
  return crc;
}

// ── Debug log relay — see GET_LOG in this file's header ────────────
const uint8_t LOG_BUFFER_LINES = 8;
const uint8_t LOG_LINE_MAX_LEN = 56; // 1 + this must fit MAX_PAYLOAD_LEN (60) — see rs485.js's LOG_LINE
char logBuffer[LOG_BUFFER_LINES][LOG_LINE_MAX_LEN + 1];
uint8_t logHead = 0, logCount = 0;

// Callable from either core — see this file's header on the locking here.
void logLine(const char* fmt, ...) {
  char formatted[96];
  va_list args;
  va_start(args, fmt);
  vsnprintf(formatted, sizeof(formatted), fmt, args);
  va_end(args);
  Serial.println(formatted);

  critical_section_enter_blocking(&logLock);
  // Ring buffer: write at the next free slot, or — once full — overwrite
  // the oldest and advance logHead past it (drop it), rather than block
  // or grow. (logHead+logCount)%N lands exactly on logHead once full,
  // which is what makes the overwrite-oldest behavior fall out for free.
  // The Pi already tags relayed lines with [Node:<name>], so the
  // "[RS485 Node] " prefix only costs relay characters there.
  static const char PREFIX[] = "[RS485 Node] ";
  const char* relayed = formatted;
  if (strncmp(relayed, PREFIX, sizeof(PREFIX) - 1) == 0) relayed += sizeof(PREFIX) - 1;
  uint8_t writeIdx = (logHead + logCount) % LOG_BUFFER_LINES;
  strncpy(logBuffer[writeIdx], relayed, LOG_LINE_MAX_LEN);
  logBuffer[writeIdx][LOG_LINE_MAX_LEN] = '\0';
  if (logCount < LOG_BUFFER_LINES) logCount++;
  else logHead = (logHead + 1) % LOG_BUFFER_LINES;
  critical_section_exit(&logLock);
}

// Fills out[LOG_LINE_MAX_LEN+1] and returns true if a line was queued.
// Only ever called from core 0 (handleGetLog()), but still locked since
// writers can come from either core.
bool popLogLine(char* out) {
  critical_section_enter_blocking(&logLock);
  bool got = logCount > 0;
  if (got) {
    strncpy(out, logBuffer[logHead], LOG_LINE_MAX_LEN + 1);
    logHead = (logHead + 1) % LOG_BUFFER_LINES;
    logCount--;
  }
  critical_section_exit(&logLock);
  return got;
}

// Serial-only, deliberately NOT routed through logLine()'s ring buffer.
// printDiagnostics() below calls this several times every single report
// cycle (once per ~10s poll) — through logLine() that would flood the
// 8-line GET_LOG ring buffer (drained at ~1 line/3s over RS485, see this
// file's header) and crowd out the actually-rare, actually-important
// events (sensor failures, CRC mismatches, bus recovery attempts) that
// GET_LOG exists to surface to the Console with no USB cable. This is for
// the bench: a live Serial Monitor connection, exactly what this feature
// was asked for — a full trail of the node's own health right up to the
// last line it ever managed to print before going silent.
void diagPrint(const char* fmt, ...) {
  char formatted[240];
  va_list args;
  va_start(args, fmt);
  vsnprintf(formatted, sizeof(formatted), fmt, args);
  va_end(args);
  Serial.println(formatted);
}


// What the UART saw since the last call. arduino-pico's RX IRQ silently
// discards bytes that arrive with a framing or break error (a second
// driver on the wire mid-byte), and bytes past its 32-entry RX queue —
// a frame that comes up short leaves no other trace of which happened.
// Read from the raw interrupt status, which latches regardless of the IRQ
// mask and which the core's handler never clears for these bits.
const uint8_t RXERR_FE = 1, RXERR_BR = 2, RXERR_OV = 4;
uint8_t takeRxErrors() {
  uart_hw_t* hw = uart_get_hw(uart0); // Serial1 == UART0 (GP0/GP1)
  uint32_t ris = hw->ris;
  hw->icr = UART_UARTICR_FEIC_BITS | UART_UARTICR_BEIC_BITS | UART_UARTICR_PEIC_BITS | UART_UARTICR_OEIC_BITS;
  uint8_t errs = 0;
  if (ris & UART_UARTRIS_FERIS_BITS) errs |= RXERR_FE;
  if (ris & UART_UARTRIS_BERIS_BITS) errs |= RXERR_BR;
  if (Serial1.overflow() || (ris & UART_UARTRIS_OERIS_BITS)) errs |= RXERR_OV;
  return errs;
}


// ── Half-duplex send: assert DE/RE, write, wait for the line to clear ─
// Core 0 only — see this file's header. Same for every role.
void sendFrame(uint8_t addr, uint8_t cmd, const uint8_t* payload, uint8_t len) {
  uint8_t head[3] = { addr, cmd, len };
  uint8_t crcInput[3 + MAX_PAYLOAD_LEN];
  memcpy(crcInput, head, 3);
  if (len > 0) memcpy(crcInput + 3, payload, len);
  uint8_t crc = crc8(crcInput, 3 + len);

  digitalWrite(RS485_DE_RE_PIN, HIGH); // transmit mode
  delayMicroseconds(50);
  unsigned long txStartUs = micros();
  Serial1.write(SYNC);
  Serial1.write(head, 3);
  if (len > 0) Serial1.write(payload, len);
  Serial1.write(crc);
  // Real production evidence: this used to be Serial1.flush(), which waits
  // on the UART's own TX-empty HARDWARE status flag. If that flag ever
  // fails to assert (a UART peripheral glitch — plausible on the same
  // noisy bus that already causes I2C hangs), flush() spins forever, the
  // digitalWrite(...LOW) below it never runs, DE/RE stays latched in
  // transmit mode permanently, and this node's receiver is now
  // permanently disabled — total, silent, unrecoverable RS485 deafness
  // with zero CRC/resync/frame-stall trace (nothing garbled ever arrives;
  // nothing arrives at all), and NO reboot, since this is a hardware
  // status-register spin, not a true infinite instruction loop the
  // watchdog reliably interrupts. Confirmed against a real 16+ minute
  // outage that never self-recovered. Fixed by never touching that flag
  // at all: a delay computed from the actual frame length and baud rate
  // is pure arithmetic against a timer — it cannot hang regardless of
  // what the UART peripheral's internal state does, and DE/RE dropping
  // back to receive is now unconditional.
  //
  // The deadline is measured from the FIRST write, not from when write()
  // returns: Serial1.write() blocks on the UART's 32-byte hardware FIFO, so
  // for a frame over 32B it returns with most of the frame already sent,
  // and waiting a full frame time after that held DE ~10ms past the last
  // stop bit — long enough to overlap the Pi's next frame. The margin
  // must stay well under the Pi's ~1ms minimum turnaround.
  uint8_t frameLen = 4 + len + 1; // sync+addr+cmd+len header (4) + payload + crc
  unsigned long txDurationUs = (unsigned long)frameLen * 10UL * 1000000UL / BAUD_RATE + 300;
  unsigned long elapsedUs = micros() - txStartUs;
  if (elapsedUs < txDurationUs) delayMicroseconds(txDurationUs - elapsedUs);
  digitalWrite(RS485_DE_RE_PIN, LOW); // back to receive — unconditional, never gated on a hardware flag

  // The transceiver's receiver stays enabled while this board drives the
  // bus, so everything just sent also arrived back on RX while core 0 was
  // blocked above and not draining it. Parsed as a frame, that echo (cut
  // short wherever the RX queue overflowed) was the bus-wide "CRC
  // mismatch / frame stall" on every node's own long replies (fe=0 ov=1),
  // and the bogus frame then ate the start of whatever real frame came
  // next — a missed poll. A node never needs to read its own transmission.
  while (Serial1.available()) Serial1.read();
  takeRxErrors(); // clear the echo's overflow so it isn't blamed on the next real frame
}

// ── Modules ────────────────────────────────────────────────────────
// One device on a node. A node file lists its modules in NODE_MODULES and
// the core calls each hook on every module, in that order. Every module:
//   - never blocks or touches I2C in a core 0 hook (begin0/loop0/handleFrame)
//   - puts anything that touches I2C in begin1/loop1 — core 1, so a wedged
//     bus can only ever stall core 1 (see the two-core section above)
//   - reads/writes state shared between the cores under sharedLock
//   - owns its command ids outright: no two module types answer the same one
const uint8_t MODULE_CLIMATE = 1, MODULE_DIAL_BRIDGE = 2, MODULE_MOTION = 3, MODULE_LINT_LIGHT = 4,
  MODULE_ZONE_AUDIO = 5; // type ids, listed in ANNOUNCE — MUST match rs485.js's MODULE_TYPES

class Module {
 public:
  virtual uint8_t typeId() const = 0;
  virtual void begin0() {}
  virtual void loop0() {}
  virtual void begin1() {}
  virtual void loop1() {}
  // A Pi command addressed to this node. Return true once this module has
  // answered it — the core stops at the first module that does.
  virtual bool handleFrame(uint8_t cmd, uint8_t* payload, uint8_t len) { return false; }
  virtual uint8_t capabilities() { return 0; }
  virtual void printDiagnostics() {} // Serial-only, after every REPORT
};

// ── Readings — what a REPORT (reply to CMD_POLL) carries ──────────────
// Any module that measures something publishes here, and the core builds
// the REPORT from whatever is currently ok — no module needs to know which
// others share its node. A module that finds its own chip claim()s the
// reading types it supplies; set()/invalidate() from a lower-ranked source
// are then ignored. That's how a board's own SCD41 wins over one relayed
// by its dial. Locks itself — never call it while holding sharedLock.
const uint8_t SENSOR_TEMPERATURE = 0x01;
const uint8_t SENSOR_HUMIDITY = 0x02;
const uint8_t SENSOR_PRESSURE = 0x03;
const uint8_t SENSOR_VOC = 0x04;
const uint8_t SENSOR_CO2 = 0x05;
const uint8_t SENSOR_MOTION = 0x06; // an event — see declareEvent()
const uint8_t SENSOR_TYPE_LIMIT = 7; // one past the highest type id

const uint8_t SOURCE_RELAY = 1, SOURCE_LOCAL = 2; // rank — higher wins

class Readings {
 public:
  void begin() { critical_section_init(&lock_); }
  void claim(uint8_t type, uint8_t source) {
    critical_section_enter_blocking(&lock_);
    if (source > r_[type].claimedBy) r_[type].claimedBy = source;
    critical_section_exit(&lock_);
  }
  void set(uint8_t type, float value, uint8_t source) {
    critical_section_enter_blocking(&lock_);
    if (source >= r_[type].claimedBy) { r_[type].value = value; r_[type].ok = true; }
    critical_section_exit(&lock_);
  }
  void invalidate(uint8_t type, uint8_t source) {
    critical_section_enter_blocking(&lock_);
    if (source >= r_[type].claimedBy) r_[type].ok = false;
    critical_section_exit(&lock_);
  }
  // An event type is in every REPORT: 1.0 if pulse()d since the last one,
  // else 0.0 — a brief edge between polls is never missed.
  void declareEvent(uint8_t type) {
    critical_section_enter_blocking(&lock_);
    r_[type].event = true;
    critical_section_exit(&lock_);
  }
  void pulse(uint8_t type) {
    critical_section_enter_blocking(&lock_);
    r_[type].pulsed = true;
    critical_section_exit(&lock_);
  }
  // Fills payload with [type 1B][value float32 4B] tuples; returns length.
  // Consumes pending pulses.
  uint8_t buildReport(uint8_t* payload) {
    static const uint8_t ORDER[] = { SENSOR_PRESSURE, SENSOR_VOC, SENSOR_TEMPERATURE, SENSOR_HUMIDITY, SENSOR_CO2, SENSOR_MOTION };
    uint8_t offset = 0;
    critical_section_enter_blocking(&lock_);
    for (uint8_t type : ORDER) {
      Reading& r = r_[type];
      float value;
      if (r.event) { value = r.pulsed ? 1.0f : 0.0f; r.pulsed = false; }
      else if (r.ok) value = r.value;
      else continue;
      payload[offset++] = type;
      memcpy(payload + offset, &value, 4);
      offset += 4;
    }
    critical_section_exit(&lock_);
    return offset;
  }
 private:
  struct Reading { float value = 0; bool ok = false; uint8_t claimedBy = 0; bool event = false; bool pulsed = false; };
  Reading r_[SENSOR_TYPE_LIMIT];
  critical_section_t lock_;
};
Readings readings;

// ── Signals — one module telling another something happened ───────────
// One-shot flags: raise() sets, take() reads and clears. Today just a PIR
// edge waking the wall dial (MotionSensor -> DialBridge), with no module
// knowing whether the other exists. Locks itself; IRQ-safe.
const uint32_t SIGNAL_WAKE = 1u << 0; // motion seen — wake a dial from idle

class Signals {
 public:
  void begin() { critical_section_init(&lock_); }
  void raise(uint32_t mask) {
    critical_section_enter_blocking(&lock_);
    pending_ |= mask;
    critical_section_exit(&lock_);
  }
  bool take(uint32_t mask) {
    critical_section_enter_blocking(&lock_);
    bool was = (pending_ & mask) != 0;
    pending_ &= ~mask;
    critical_section_exit(&lock_);
    return was;
  }
 private:
  uint32_t pending_ = 0;
  critical_section_t lock_;
};
Signals signals;

// ── Remote firmware update — see this file's header + rs485.js's header ─
bool fwActive = false;
uint32_t fwExpectedSize = 0;
uint32_t fwExpectedCrc = 0;
uint32_t fwBytesWritten = 0;
uint32_t fwCrcState = 0xFFFFFFFF; // running, NOT yet inverted — inverted only when finalizing, see handleFwEnd()

// Same standard CRC-32 (IEEE 802.3/zlib) as rs485.js's crc32() — must
// match bit-for-bit, since FW_END's whole-image check only means anything
// if both sides compute the identical value. Runs one byte at a time (no
// lookup table) — only executes during an explicit firmware push, never on
// the hot poll path, so the extra cycles don't matter.
uint32_t crc32Update(uint32_t crc, const uint8_t* data, size_t len) {
  for (size_t i = 0; i < len; i++) {
    crc ^= data[i];
    for (int b = 0; b < 8; b++) {
      crc = (crc & 1) ? (0xEDB88320 ^ (crc >> 1)) : (crc >> 1);
    }
  }
  return crc;
}

void handleFwBegin(uint8_t* payload, uint8_t len) {
  uint8_t ack[2] = { 0, 0 }; // stage=0, ok=0 unless proven otherwise below
  if (len < 8) { sendFrame(busAddress, CMD_FW_ACK, ack, 2); return; }
  memcpy(&fwExpectedSize, payload, 4);
  memcpy(&fwExpectedCrc, payload + 4, 4);
  fwBytesWritten = 0;
  fwCrcState = 0xFFFFFFFF;
  fwActive = Update.begin(fwExpectedSize);
  if (!fwActive) logLine("[RS485 Node] Firmware update rejected: Update.begin(%lu) failed.", (unsigned long)fwExpectedSize);
  ack[1] = fwActive ? 1 : 0;
  sendFrame(busAddress, CMD_FW_ACK, ack, 2);
}

void handleFwChunk(uint8_t* payload, uint8_t len) {
  uint16_t seq = 0;
  bool ok = false;
  if (len >= 2) {
    memcpy(&seq, payload, 2);
    if (fwActive) {
      uint8_t* data = payload + 2;
      uint8_t dataLen = len - 2;
      size_t written = Update.write(data, dataLen);
      ok = (written == dataLen);
      if (ok) {
        fwCrcState = crc32Update(fwCrcState, data, dataLen);
        fwBytesWritten += dataLen;
      } else {
        logLine("[RS485 Node] Firmware chunk write failed at seq %u.", seq);
        fwActive = false; // abort — FW_END will see the incomplete count and refuse to finalize
      }
    }
  }
  uint8_t ack[4] = { 1, (uint8_t)(ok ? 1 : 0), 0, 0 };
  memcpy(ack + 2, &seq, 2);
  sendFrame(busAddress, CMD_FW_ACK, ack, 4);
}

void handleFwEnd() {
  bool ok = false;
  if (fwActive && fwBytesWritten == fwExpectedSize) {
    uint32_t finalCrc = ~fwCrcState;
    if (finalCrc == fwExpectedCrc) {
      ok = Update.end(true);
      if (!ok) logLine("[RS485 Node] Firmware Update.end() failed verification.");
    } else {
      logLine("[RS485 Node] Firmware CRC mismatch (got %08lX, expected %08lX).", (unsigned long)finalCrc, (unsigned long)fwExpectedCrc);
    }
  } else {
    logLine("[RS485 Node] Firmware END with no active/incomplete transfer (%lu/%lu bytes).", (unsigned long)fwBytesWritten, (unsigned long)fwExpectedSize);
  }
  fwActive = false;

  uint8_t ack[2] = { 2, (uint8_t)(ok ? 1 : 0) };
  sendFrame(busAddress, CMD_FW_ACK, ack, 2);
  if (ok) {
    delay(100); // let the ACK's bytes actually clear the RS485 transceiver before this board disappears
    rp2040.reboot();
  }
}

void handleGetLog() {
  char text[LOG_LINE_MAX_LEN + 1];
  uint8_t payload[1 + LOG_LINE_MAX_LEN];
  if (popLogLine(text)) {
    uint8_t textLen = strlen(text);
    payload[0] = 1;
    memcpy(payload + 1, text, textLen);
    sendFrame(busAddress, CMD_LOG_LINE, payload, 1 + textLen);
  } else {
    payload[0] = 0;
    sendFrame(busAddress, CMD_LOG_LINE, payload, 1);
  }
}

