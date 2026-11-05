/**
 * RS485 node runtime — setup()/loop() for every node, driving the core
 * (Core.h) and the node's NODE_MODULES. Included by rs485_node.ino right
 * after the selected src/nodes/*.h, so everything a node declares exists
 * by the time this compiles.
 */
#pragma once

const uint8_t NODE_MODULE_COUNT = sizeof(NODE_MODULES) / sizeof(NODE_MODULES[0]);

const char* nodeName() {
  return NODE_ROLE_MARKER + sizeof("SMARTHOME_NODE_ROLE=") - 1;
}

uint8_t nodeCapabilities() {
  uint8_t caps = CAP_BASE;
  for (Module* m : NODE_MODULES) caps |= m->capabilities();
  return caps;
}

// ── Discovery ──────────────────────────────────────────────────────
// An unconfigured board never transmits on its own: the Pi broadcasts
// CMD_DISCOVER (payload [slots 1B]) while holding the bus, and each
// unconfigured board answers ANNOUNCE in a random one of `slots`
// DISCOVER_SLOT_MS-wide slots after it. Two new boards that happen to pick
// the same slot garble each other — never anyone else's traffic — and just
// try again next round with fresh random slots. A Pi that has never sent
// DISCOVER (server code from before this existed) leaves an unconfigured
// board falling back to the old unsolicited ANNOUNCE every
// ANNOUNCE_INTERVAL_MS, so it can still be found.
const unsigned long DISCOVER_SLOT_MS = 20;            // an ANNOUNCE is ~18 bytes ≈ 19ms at 9600 baud
const unsigned long DISCOVER_FALLBACK_MS = 30000;     // no DISCOVER heard in this long -> fall back
unsigned long lastDiscoverAt = 0;                     // 0 = never heard one
unsigned long announceDueAt = 0;                      // 0 = nothing scheduled

void sendAnnounce() {
  uint8_t payload[11 + NODE_MODULE_COUNT];
  memcpy(payload, uniqueId, 8);
  payload[8] = nodeCapabilities();
  payload[9] = NODE_ROLE_ID;
  payload[10] = NODE_MODULE_COUNT;
  for (uint8_t i = 0; i < NODE_MODULE_COUNT; i++) payload[11 + i] = NODE_MODULES[i]->typeId();
  sendFrame(0x00, CMD_ANNOUNCE, payload, sizeof(payload));
  announcesSent++;
  diagPrint("[RS485 Node] ANNOUNCE #%lu sent (unconfigured, waiting for the Console to assign an address)", announcesSent);
}

void handleDiscover(uint8_t* payload, uint8_t len) {
  lastDiscoverAt = millis();
  if (busAddress != 0x00 || len < 1 || payload[0] == 0) return;
  announceDueAt = millis() + random(payload[0]) * DISCOVER_SLOT_MS + 1; // +1 so a slot-0 draw still reads as "scheduled"
}

void serviceAnnounce() {
  if (busAddress != 0x00) { announceDueAt = 0; return; }
  unsigned long now = millis();
  if (announceDueAt && (long)(now - announceDueAt) >= 0) {
    announceDueAt = 0;
    sendAnnounce();
  } else if (now - (lastDiscoverAt ? lastDiscoverAt : bootAtMs) > DISCOVER_FALLBACK_MS && now - lastAnnounce >= ANNOUNCE_INTERVAL_MS) {
    // Measured from boot until the first DISCOVER — a fresh board stays
    // silent for the Pi's first round instead of announcing unprompted.
    lastAnnounce = now;
    sendAnnounce();
  }
}

// Serial-only (diagPrint), same reasoning as printNodeDiagnostics(). Runs on
// its own timer, NOT per-poll like printNodeDiagnostics() — that one only ever
// fires when the Pi polls this node, so an unconfigured or unreachable
// node used to be completely silent over USB.
void printBusStatus() {
  char idHex[17];
  for (int i = 0; i < 8; i++) snprintf(idHex + i * 2, 3, "%02x", uniqueId[i]);
  unsigned long now = millis();
  char heardAgo[16];
  if (lastFrameToUsAt) snprintf(heardAgo, sizeof(heardAgo), "%lus", (now - lastFrameToUsAt) / 1000);
  else strcpy(heardAgo, "never");
  diagPrint("[RS485 Node] bus: node=%s addr=%d%s id=%s announces=%lu rxBytes=%lu validFrames=%lu toUs=%lu lastToUsAgo=%s crcFail=%lu stalls=%lu",
    nodeName(), busAddress, busAddress == 0x00 ? " (UNCONFIGURED, announcing)" : " (configured, NOT announcing)",
    idHex, announcesSent, rxBytesTotal, validFramesSeen, framesToUs, heardAgo,
    crcFailures, frameStalls);
  if (rxBytesTotal == 0 && now - bootAtMs > 15000) {
    diagPrint("[RS485 Node] bus: WARNING — zero bytes received in %lus. RX path (GP1 <- RO) or module power/A-B likely not connected.", (now - bootAtMs) / 1000);
  }
}

// Which node this board's EEPROM belongs to. A board reflashed as a
// different node still has its old bus address in byte 0, and the Pi would
// keep polling it as the old node — so a mismatch drops the address and
// the board announces fresh, which is also how the server learns which
// node it is. That includes boards from before node ids existed (0xFF,
// never written): each announces once after its first flash with this
// firmware and the server re-sends its address (rs485.js's
// reclaimAddress()) — so update the Pi first.
void loadAddressFromEEPROM() {
  EEPROM.begin(EEPROM_SIZE);
  uint8_t storedRole = EEPROM.read(EEPROM_ROLE_BYTE);
  if (storedRole != NODE_ROLE_ID) {
    roleChangedFrom = storedRole;
    EEPROM.write(EEPROM_ADDR_BYTE, 0x00);
    EEPROM.write(EEPROM_ROLE_BYTE, NODE_ROLE_ID);
    EEPROM.commit();
  }
  busAddress = EEPROM.read(EEPROM_ADDR_BYTE);
  if (busAddress == 0xFF) busAddress = 0x00; // erased flash reads as 0xFF, treat as unconfigured
}

void saveAddressToEEPROM(uint8_t addr) {
  busAddress = addr;
  EEPROM.write(EEPROM_ADDR_BYTE, addr);
  EEPROM.commit();
}

// ── Diagnostics ──────────────────────────────────────────────────
// Called once from setup(), right after loadAddressFromEEPROM() (which has
// already done EEPROM.begin()). Answers the two questions that matter most
// when this node's been reported dead: did it actually reboot (and how
// many times total, across power cycles — bootCount survives power loss,
// unlike the watchdog peripheral's own scratch registers, which only
// survive a watchdog-triggered reset specifically), and was THIS boot
// caused by the watchdog catching a hang.
void logBootDiagnostics() {
  bootCount = EEPROM.read(EEPROM_BOOT_COUNT_BYTE);
  if (bootCount == 0xFF) bootCount = 0; // erased flash reads as 0xFF
  bootCount++;
  EEPROM.write(EEPROM_BOOT_COUNT_BYTE, bootCount);

  watchdogRebootCount = EEPROM.read(EEPROM_WDT_REBOOT_COUNT_BYTE);
  if (watchdogRebootCount == 0xFF) watchdogRebootCount = 0;
  lastRebootWasWatchdog = watchdog_caused_reboot();
  if (lastRebootWasWatchdog) {
    watchdogRebootCount++;
    EEPROM.write(EEPROM_WDT_REBOOT_COUNT_BYTE, watchdogRebootCount);
  }
  EEPROM.commit();

  logLine("[RS485 Node] ==== BOOT #%u (lifetime, survives power loss) ====", bootCount);
  // watchdog_caused_reboot() only splits "watchdog" from "everything else".
  // CHIP_RESET names which everything-else (a watchdog reset leaves it
  // untouched, so it's only consulted when the watchdog didn't fire):
  // power-on/brown-out vs the RUN pin (the RP2040-Zero's RESET button) vs a
  // debugger. Several boards logging the same one in the same second is
  // what tells a shared cause apart from a per-board one.
  uint32_t chipReset = vreg_and_chip_reset_hw->chip_reset;
  const char* cause = lastRebootWasWatchdog ? "WATCHDOG (this node was HUNG)"
    : (chipReset & VREG_AND_CHIP_RESET_CHIP_RESET_HAD_POR_BITS) ? "power-on / brown-out"
    : (chipReset & VREG_AND_CHIP_RESET_CHIP_RESET_HAD_RUN_BITS) ? "RUN pin / reset button"
    : (chipReset & VREG_AND_CHIP_RESET_CHIP_RESET_HAD_PSM_RESTART_BITS) ? "debug port"
    : "unknown";
  logLine("[RS485 Node] Reset cause: %s (chip_reset=%08lX)", cause, (unsigned long)chipReset);
  logLine("[RS485 Node] Watchdog-caused reboots so far: %u of %u total boots", watchdogRebootCount, bootCount);
  if (roleChangedFrom) {
    logLine("[RS485 Node] Node changed (was #%u) -> %s: address cleared, announcing", roleChangedFrom, nodeName());
  }
}


// The per-REPORT Serial dump — the node-wide half; each module adds its
// own lines (Module::printDiagnostics()). See diagPrint()'s comment on why
// this is Serial-only, not relayed.
void printNodeDiagnostics() {
  unsigned long heartbeatMs, loop1GapMs;
  critical_section_enter_blocking(&sharedLock);
  heartbeatMs = core1HeartbeatMs;
  loop1GapMs = maxLoop1GapMs;
  critical_section_exit(&sharedLock);

  unsigned long now = millis();
  diagPrint("[RS485 Node] diag: node=%s up=%lus addr=%d polls=%lu reports=%lu lastPollGapMs=%lu",
    nodeName(), now / 1000, busAddress, pollsReceived, reportsSent, lastPollGapMs);
  diagPrint("[RS485 Node] diag: freeHeap=%lu totalHeap=%lu crcFail=%lu resyncDrops=%lu frameStalls=%lu",
    (unsigned long)rp2040.getFreeHeap(), (unsigned long)rp2040.getTotalHeap(), crcFailures, resyncDrops, frameStalls);
  // core1HeartbeatAgoMs is the single most important line if a core 1 hang
  // ever recurs: a large/growing value here IS core 1 wedged, in real time,
  // well before CORE1_STALL_THRESHOLD_MS forces a reboot. maxLoop1GapMs is
  // measured on core 1 itself — see its own comment in Core.h for telling
  // a genuine slowdown apart from harmless sampling drift.
  diagPrint("[RS485 Node] diag: maxLoopGapMs=%lu core1HeartbeatAgoMs=%lu maxLoop1GapMs=%lu",
    maxLoopGapMs, now - heartbeatMs, loop1GapMs);
  diagPrint("[RS485 Node] diag: bootCount=%u watchdogReboots=%u lastRebootWasWatchdog=%d",
    bootCount, watchdogRebootCount, lastRebootWasWatchdog);
  for (Module* m : NODE_MODULES) m->printDiagnostics();
}

// Built from `readings` — whatever this node's modules currently have ok.
void sendReport() {
  uint8_t payload[SENSOR_TYPE_LIMIT * 5];
  uint8_t len = readings.buildReport(payload);
  sendFrame(busAddress, CMD_REPORT, payload, len);
  reportsSent++;
  printNodeDiagnostics();
}

void handleFrame(uint8_t addr, uint8_t cmd, uint8_t* payload, uint8_t len) {
  if (addr == 0x00) { // broadcasts
    if (cmd == CMD_ASSIGN && len == 9 && memcmp(payload, uniqueId, 8) == 0) {
      saveAddressToEEPROM(payload[8]);
      logLine("[RS485 Node] Assigned bus address %d", busAddress);
    } else if (cmd == CMD_DISCOVER) {
      handleDiscover(payload, len);
    }
    return;
  }
  if (busAddress == 0x00 || addr != busAddress) return; // not for us
  framesToUs++;
  lastFrameToUsAt = millis();

  if (cmd == CMD_POLL) {
    unsigned long now = millis();
    if (lastPollAt != 0) lastPollGapMs = now - lastPollAt; // the GAP between polls — printNodeDiagnostics() runs right after this, so "time since the last poll" would always read ~0
    lastPollAt = now;
    pollsReceived++;
    sendReport();
  } else if (cmd == CMD_FW_BEGIN) {
    handleFwBegin(payload, len);
  } else if (cmd == CMD_FW_CHUNK) {
    handleFwChunk(payload, len);
  } else if (cmd == CMD_FW_END) {
    handleFwEnd();
  } else if (cmd == CMD_GET_LOG) {
    handleGetLog();
  } else {
    for (Module* m : NODE_MODULES) {
      if (m->handleFrame(cmd, payload, len)) break;
    }
  }
}

// ── Receive + dispatch ─────────────────────────────────────────────
uint8_t rxBuf[128]; // a full-length LOG_LINE from another node is 62B on the wire
uint8_t rxLen = 0;

// Resync safety net, mirrors the Pi-side master's identical fix in
// server/services/rs485.js's onData() — read that comment for the full
// reasoning. Short version: a stray byte that happens to equal SYNC (bus
// noise — exactly what inadequate termination makes more likely) can make
// everything from here look like the start of a frame that will never
// actually complete. Left unchecked, this node waits at "not enough bytes
// yet" forever, on every single loop() iteration — meaning it silently
// stops parsing ANY future bytes, including real POLL requests from the
// master, even though it's still receiving them electrically. Two checks:
// an implausible len drops the sync byte immediately, a plausible-but-
// never-completing one times out.
const unsigned long FRAME_STALL_MS = 500; // a full 30B frame takes ~30ms at 9600 baud — generous margin
bool awaitingFrame = false;
unsigned long awaitingFrameSince = 0;

void pollSerial() {
  while (Serial1.available()) {
    rxBytesTotal++;
    if (rxLen < sizeof(rxBuf)) rxBuf[rxLen++] = Serial1.read();
    else { rxLen = 0; awaitingFrame = false; } // overflow, drop and resync on next SYNC byte
  }
  if (rxLen < 4) { awaitingFrame = false; return; }

  // Find sync byte
  uint8_t start = 0;
  while (start < rxLen && rxBuf[start] != SYNC) start++;
  if (start > 0) { memmove(rxBuf, rxBuf + start, rxLen - start); rxLen -= start; }
  if (rxLen < 4) { awaitingFrame = false; return; }

  uint8_t len = rxBuf[3];
  if (len > MAX_PAYLOAD_LEN) {
    memmove(rxBuf, rxBuf + 1, rxLen - 1); // not a real header — drop just the sync byte, resync next call
    rxLen -= 1;
    awaitingFrame = false;
    resyncDrops++;
    return;
  }

  if (rxLen < (uint16_t)(4 + len + 1)) { // wait for full frame
    if (!awaitingFrame) { awaitingFrame = true; awaitingFrameSince = millis(); }
    else if (millis() - awaitingFrameSince > FRAME_STALL_MS) {
      memmove(rxBuf, rxBuf + 1, rxLen - 1);
      rxLen -= 1;
      awaitingFrame = false;
      frameStalls++;
      uint8_t e = takeRxErrors();
      logLine("[RS485 Node] Frame stall, dropped 1B (#%lu) fe=%d br=%d ov=%d", frameStalls,
        !!(e & RXERR_FE), !!(e & RXERR_BR), !!(e & RXERR_OV));
    }
    return;
  }
  awaitingFrame = false;

  uint8_t addr = rxBuf[1], cmd = rxBuf[2];
  uint8_t crc = crc8(rxBuf + 1, 3 + len);
  uint8_t receivedCrc = rxBuf[4 + len];
  uint8_t* payload = rxBuf + 4;

  uint8_t e = takeRxErrors();
  if (crc == receivedCrc) {
    validFramesSeen++;
    handleFrame(addr, cmd, payload, len);
  } else {
    crcFailures++;
    // Kept within LOG_LINE_MAX_LEN so the error flags survive the relay.
    logLine("[RS485 Node] CRC bad a=%d got=%02X exp=%02X cmd=%02X len=%d fe=%d br=%d ov=%d", addr, receivedCrc, crc, cmd, len,
      !!(e & RXERR_FE), !!(e & RXERR_BR), !!(e & RXERR_OV));
  }

  uint8_t frameLen = 4 + len + 1;
  memmove(rxBuf, rxBuf + frameLen, rxLen - frameLen);
  rxLen -= frameLen;
}


// ── Core 0 ─────────────────────────────────────────────────────────
void nodeSetup0() {
  Serial.begin(115200);
  // Native USB serial drops anything printed before the host finishes
  // enumerating the port — at the old 100ms, the boot banner (including the
  // address) was always lost. 1s gives the monitor time to attach. The
  // watchdog isn't armed until later in setup(), and bootAtMs is set after
  // this, so neither the watchdog nor CORE0_BOOT_GRACE_MS is affected.
  delay(1000);
  bootAtMs = millis();

  // MUST happen before core 1 ever starts touching any lock — relies on
  // arduino-pico's documented core-1-starts-after-core-0's-setup()-returns
  // ordering, see Core.h's header.
  critical_section_init(&sharedLock);
  critical_section_init(&logLock);
  readings.begin();
  signals.begin();

  pinMode(RS485_DE_RE_PIN, OUTPUT);
  digitalWrite(RS485_DE_RE_PIN, LOW);
  Serial1.setTX(0);
  Serial1.setRX(1);
  // The default RX queue holds 31 bytes — any core-0 stall over ~32ms at
  // 9600 baud drops bytes mid-frame. 256 covers the longest frame many
  // times over.
  Serial1.setFIFOSize(256);
  Serial1.begin(BAUD_RATE);

  pico_unique_board_id_t idOut;
  pico_get_unique_board_id(&idOut);
  memcpy(uniqueId, idOut.id, 8);
  randomSeed(micros() ^ ((uint32_t)uniqueId[0] << 24 | (uint32_t)uniqueId[3] << 16 | (uint32_t)uniqueId[5] << 8 | uniqueId[7])); // discovery slots must differ board to board

  for (Module* m : NODE_MODULES) m->begin0();

  loadAddressFromEEPROM();
  logBootDiagnostics();

  rp2040.wdt_begin(WATCHDOG_TIMEOUT_MS); // see WATCHDOG_TIMEOUT_MS's comment in Core.h

  logLine("[RS485 Node] Boot complete. Node %s, address %d%s", nodeName(), busAddress, busAddress == 0x00 ? " (unconfigured)" : "");
  diagPrint("[RS485 Node] %s, %u module(s)", NODE_ROLE_MARKER, NODE_MODULE_COUNT);
  printBusStatus();
  lastBusStatusAt = millis();
  // Core 1 (setup1()/loop1()) starts automatically once setup() returns.
}

void nodeLoop0() {
  // Pet the watchdog unless core 1 has gone quiet for too long — see
  // CORE1_STALL_THRESHOLD_MS/CORE0_BOOT_GRACE_MS and Core.h's header for
  // the full reasoning. This is the crux of the whole fix: core 0 itself
  // never blocks on anything that could hang, so it can always truthfully
  // answer "is core 1 actually still alive" and only give up on it
  // (letting the watchdog force a full reboot) when it genuinely has gone
  // silent, not just because THIS loop happened to stall.
  unsigned long core1Age;
  critical_section_enter_blocking(&sharedLock);
  core1Age = millis() - core1HeartbeatMs;
  critical_section_exit(&sharedLock);
  if (millis() - bootAtMs < CORE0_BOOT_GRACE_MS || core1Age < CORE1_STALL_THRESHOLD_MS) {
    rp2040.wdt_reset();
  }

  // Tracks the longest gap this node has ever seen between two loop()
  // iterations — core 0 should never meaningfully stall anymore (it never
  // touches I2C), so this should stay near-zero; a creep here would now
  // point at something new, not the original I2C hang.
  unsigned long now = millis();
  if (lastLoopAt != 0) {
    unsigned long gap = now - lastLoopAt;
    if (gap > maxLoopGapMs) maxLoopGapMs = gap;
  }
  lastLoopAt = now;

  for (Module* m : NODE_MODULES) m->loop0();

  pollSerial();
  serviceAnnounce();

  if (millis() - lastBusStatusAt >= BUS_STATUS_INTERVAL_MS) {
    lastBusStatusAt = millis();
    printBusStatus();
  }
}

// ── Core 1 ─────────────────────────────────────────────────────────
void nodeSetup1() {
  for (Module* m : NODE_MODULES) m->begin1();
  critical_section_enter_blocking(&sharedLock);
  core1HeartbeatMs = millis();
  critical_section_exit(&sharedLock);
}

unsigned long lastLoop1At = 0; // core 1 local — see maxLoop1GapMs's comment in Core.h

void nodeLoop1() {
  // Measured BEFORE the heartbeat write below, using the same millis()
  // call, so this and core1HeartbeatMs always agree on "now" for a given
  // iteration — see maxLoop1GapMs's comment for why this exists
  // (distinguishing a real core 1 slowdown from core 0 just occasionally
  // sampling mid-read).
  unsigned long now1 = millis();
  unsigned long loop1Gap = lastLoop1At == 0 ? 0 : now1 - lastLoop1At;
  lastLoop1At = now1;

  // Heartbeat FIRST, unconditionally, before anything that could block —
  // this is what core 0 watches to decide whether it's still safe to keep
  // petting the watchdog (see nodeLoop0()). If a module's I2C call hangs
  // right after this, the heartbeat simply stops advancing from here,
  // which is exactly the signal core 0 needs.
  critical_section_enter_blocking(&sharedLock);
  core1HeartbeatMs = now1;
  if (loop1Gap > maxLoop1GapMs) maxLoop1GapMs = loop1Gap;
  critical_section_exit(&sharedLock);

  for (Module* m : NODE_MODULES) m->loop1();
  delay(1); // a node whose modules have nothing on core 1 would otherwise spin on sharedLock
}
