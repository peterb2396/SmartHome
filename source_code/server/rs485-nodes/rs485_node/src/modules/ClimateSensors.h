/**
 * ClimateSensors — BME680 and/or SCD41 on the node's i2c0 (shared core:
 * src/core/Core.h)
 * ─────────────────────────────────────────────────────────────────
 * Confirmed working against real hardware (basement node) — temp, humidity,
 * VOC, and CO2 all landing in REPORTs and reaching the frontend. New nodes:
 * watch Serial monitor output, confirm ANNOUNCE frames arrive at the Pi
 * (`server/services/rs485.js`, also visible live on the Console page's
 * Terminal panel), then confirm sensor values land on a REPORT.
 *
 * Pure I/O transport, same role as server/esp32/suburban_node.ino's
 * relationship to the car-tracking logic — no decision logic here, just
 * read sensors and answer the bus master's polls. Every zone runs one of
 * these; multiple nodes share one RS485 bus (a pair of wires), and the
 * master (rs485.js, connected via a USB-to-RS485 adapter on the Pi)
 * addresses each node individually.
 *
 * Both chips are auto-detected at boot (begin1()) — a node lists this
 * module and gets whichever are actually wired; nothing to configure. A
 * dial-relay build's SCD41 is on the dial cable, not i2c0, and the probe
 * correctly doesn't find it (see DialBridge.h). What it measures goes into
 * Core.h's `readings` as SOURCE_LOCAL, which outranks a dial's relay.
 *
 * One per node — it owns i2c0 (Wire). List it BEFORE a DialBridge in
 * NODE_MODULES, so its chips are claimed before the dial's first relay.
 *
 * ── Hardware per node ────────────────────────────────────────────
 *   RP2040 board (e.g. Pico, Pico W used purely for its RP2040 — no
 *     Wi-Fi needed for this node type)
 *   TTL-to-RS485 converter (e.g. MAX485/MAX3485 module) — DE and RE
 *     pins tied together on most breakout boards, driven from one GPIO
 *   LM2596 buck converter — steps the bus's 24V feed down to 5V for the
 *     RP2040's VSYS input (RP2040 logic itself is 3.3V, regulated on-board)
 *     — this same 5V rail also feeds an attached dial, if any
 *   Thermostat-zone nodes: SCD41 only (CO2 + its own onboard RH and temp —
 *     see readClimateSensors()/ClimateState's comment on why humidity
 *     and temperature can each come from either chip) — no BME680 on
 *     these; it simply isn't found at boot and bmeReady stays false.
 *   Basement/attic monitor nodes only: BME680 (temp/pressure/humidity/
 *     VOC) + SCD41 (CO2) — the full sensor set lives here, not on the
 *     thermostat zones
 *   A wall dial is a separate module (DialBridge.h) on the OTHER I2C
 *     peripheral — see that file for why it can never share this bus
 *
 *
 * ── Wiring ───────────────────────────────────────────────────────
 *   BME680 SDA/SCL                       → RP2040 GPIO 4 / GPIO 5 (I2C0) —
 *                                           this board's general-purpose
 *                                           I2C0 bus, always brought up
 *                                           regardless of what's actually
 *                                           wired to it (BME680/SCD41
 *                                           today, reed switches/relays/
 *                                           etc. later) — reserved for
 *                                           this, independent of the dial.
 *   SCD41  SDA/SCL                       → same I2C0 bus (if present)
 */
#pragma once
#include "../core/Core.h"
#include <Wire.h>
#include <Adafruit_Sensor.h>
#include "Adafruit_BME680.h"
#include <SparkFun_SCD4x_Arduino_Library.h>

// Set by the ClimateSensors constructor — i2c0 SDA/SCL, GPIO 4/5 on every
// board so far. Serial1's TX/RX get the same explicit treatment via
// setTX()/setRX() in Runtime.h.
int climateSdaPin = 4, climateSclPin = 5;

SCD4x scd41;
Adafruit_BME680 bme;

// ── Cross-core shared state ─────────────────────────────────────────
// Everything core 1 (I2C) publishes for core 0 (RS485) to read. Copied in
///out as a whole struct under sharedLock — cheap (it's all plain fields,
// no pointers), and simplest to reason about correctly: exactly one lock,
// held only ever for a plain memory copy, never around anything that
// could itself block. See Core.h's two-core section for the full design.
// Diagnostics/bookkeeping only — what the REPORT carries is published to
// Core.h's `readings`.
struct ClimateState {
  float tempF = 0, humidity = 0, pressureHpa = 0, voc = 0, co2 = 0;
  bool bmeReady = false, scd41Ready = false; // sensor FOUND at begin1() — never changes after
  bool bmeOk = false, co2Ok = false;         // did the LAST read attempt succeed
  // Humidity is tracked separately from bmeOk on purpose — it can come
  // from EITHER chip (SCD4x measures its own onboard RH for CO2
  // compensation, and exposes it via getHumidity(), same as BME680 does)
  // — see readClimateSensors() for which one actually wins on a given
  // node. Zones with no BME680 at all (most of them — see envSensors.js's
  // header on the server) still get a real RH reading this way, not just
  // co2.
  bool humidityOk = false;
  unsigned long lastGoodHumidityAtMs = 0;
  // Temperature, same story as humidity above — the SCD41 measures its own
  // onboard temperature (for its own CO2 compensation) and exposes it via
  // getTemperature(), so a zone with no BME680 at all still gets a real
  // temperature reading this way rather than reporting none. BME680 wins
  // whenever present (readClimateSensors() sets this branch first; the
  // SCD41 branch only overwrites it when !bmeReadyLocal).
  bool tempOk = false;
  unsigned long lastGoodTempAtMs = 0;
  unsigned long lastGoodBmeAtMs = 0;         // core 1's millis() at its last successful BME680 read
  unsigned long lastGoodCo2AtMs = 0;         // core 1's millis() at its last successful SCD41 read

  unsigned long bmeFailTotal = 0, bmeFailStreak = 0, lastBmeReadMs = 0;
  unsigned long scd41FailTotal = 0, scd41FailStreak = 0, lastScd41ReadMs = 0;
  unsigned long i2cRecoveries = 0; // see i2cBusRecovery() — I2C0/BME680/SCD41 only now, see below
};
ClimateState climateState;

const unsigned long I2C_FAIL_RECOVERY_THRESHOLD = 3; // consecutive real (non-hang) failures before attempting a bus recovery
float gasBaselineOhms = 0; // learned on first few readings, for the VOC heuristic — core 1 only

// Manual SCL/SDA toggling to release a slave stuck holding the I2C bus low
// mid-transaction — the standard software recovery: up to 9 clock pulses
// (enough for a slave to finish clocking out whatever byte it's stuck on
// and release SDA), then a manually-issued STOP condition. No true
// open-drain pinMode needed — SCL/SDA are only ever actively driven LOW;
// "high" is just releasing the pin to INPUT_PULLUP and letting the bus's
// own (required) pull-up resistors do the rest. This can only help the
// "reads are failing/erroring but the call still RETURNS" case — it
// cannot rescue a call that's already blocked forever inside the Wire
// library; only the core-1-stall-triggered watchdog reboot can recover
// from that now. Logged unconditionally either way — how often this fires
// is itself useful evidence.
void i2cSetSCL(bool high) {
  if (high) pinMode(climateSclPin, INPUT_PULLUP);
  else { pinMode(climateSclPin, OUTPUT); digitalWrite(climateSclPin, LOW); }
}
void i2cSetSDA(bool high) {
  if (high) pinMode(climateSdaPin, INPUT_PULLUP);
  else { pinMode(climateSdaPin, OUTPUT); digitalWrite(climateSdaPin, LOW); }
}
void i2cBusRecovery() {
  unsigned long attemptNum;
  critical_section_enter_blocking(&sharedLock);
  climateState.i2cRecoveries++;
  attemptNum = climateState.i2cRecoveries;
  critical_section_exit(&sharedLock);

  logLine("[RS485 Node] I2C bus recovery attempt #%lu starting...", attemptNum);
  Wire.end();
  i2cSetSDA(true);
  i2cSetSCL(true);
  delayMicroseconds(10);

  int pulses = 0;
  while (pulses < 9 && digitalRead(climateSdaPin) == LOW) {
    i2cSetSCL(false);
    delayMicroseconds(5);
    i2cSetSCL(true);
    delayMicroseconds(5);
    pulses++;
  }

  // Manual STOP: SDA low->high while SCL is high.
  i2cSetSDA(false);
  delayMicroseconds(5);
  i2cSetSCL(true);
  delayMicroseconds(5);
  i2cSetSDA(true);
  delayMicroseconds(5);

  Wire.setSDA(climateSdaPin);
  Wire.setSCL(climateSclPin);
  Wire.begin();
  logLine("[RS485 Node] I2C bus recovery #%lu done (%d clock pulses, SDA %s after)",
    attemptNum, pulses, digitalRead(climateSdaPin) == HIGH ? "released" : "STILL STUCK LOW");
}

// Rough baseline-relative heuristic, NOT a calibrated air-quality index —
// BME680's raw gas resistance needs Bosch's proprietary BSEC library for
// that, which has real licensing/integration hurdles (see the Console
// plan's notes). Higher resistance == cleaner air, so this normalizes
// against a self-learned baseline and inverts it into a 0-100 "worse air
// = lower score" scale that's at least directionally useful.
float vocHeuristic(float gasResistanceOhms) {
  if (gasBaselineOhms <= 0) gasBaselineOhms = gasResistanceOhms; // first reading seeds the baseline
  else gasBaselineOhms = gasBaselineOhms * 0.995 + gasResistanceOhms * 0.005; // slow-moving baseline

  float ratio = gasResistanceOhms / gasBaselineOhms; // >1 cleaner than baseline, <1 worse
  float score = 50.0 + (ratio - 1.0) * 100.0;
  if (score < 0) score = 0;
  if (score > 100) score = 100;
  return score;
}

// The actual blocking I2C work — this and only this can ever wedge, and
// wedging it only ever freezes core 1 (see Core.h's header). Runs on
// its own schedule (SENSOR_READ_INTERVAL_MS), not per-RS485-poll — core 0
// just serves whatever's freshest whenever a REPORT is actually requested.
const unsigned long SENSOR_READ_INTERVAL_MS = 2000;
unsigned long lastSensorReadAttempt = 0;

// How long getDataReadyStatus() can keep saying "not ready" before this
// node stops calling it benign and treats it as a real failure instead —
// see the co2Ok handling below for the full story. The chip's own
// natural cycle is ~5s; this is 6x that, generous enough to never
// false-trip on normal timing jitter, but still short enough that a
// physically removed/dead sensor gets caught and marked stale within
// well under a minute instead of never.
const unsigned long SCD41_READ_TIMEOUT_MS = 30000;
unsigned long lastScd41RestartAtMs = 0; // core 1 only — rate-limits the restart below to once per SCD41_READ_TIMEOUT_MS

void readClimateSensors() {
  bool bmeReadyLocal, scd41ReadyLocal;
  critical_section_enter_blocking(&sharedLock);
  bmeReadyLocal = climateState.bmeReady;
  scd41ReadyLocal = climateState.scd41Ready;
  critical_section_exit(&sharedLock);

  bool bmeOk = false;
  unsigned long bmeMs = 0;
  float tempF = 0, humidity = 0, pressureHpa = 0, voc = 0;
  if (bmeReadyLocal) {
    unsigned long start = millis();
    bmeOk = bme.performReading();
    bmeMs = millis() - start;
    if (bmeOk) {
      tempF = bme.temperature * 9.0 / 5.0 + 32.0;
      humidity = bme.humidity;
      pressureHpa = bme.pressure / 100.0;
      voc = vocHeuristic(bme.gas_resistance);
    }
  }

  // The SCD41 only produces a NEW measurement roughly every 5 seconds
  // (its own internal periodic-measurement cadence, started once in
  // begin1()) — it does not mean anything went wrong if we happen to ask
  // again before that's elapsed. getDataReadyStatus() is a fast (~1ms)
  // status-register check with no data transfer; only call the real
  // readMeasurement() once it says yes, so a `false` from readMeasurement()
  // itself always means an ACTUAL read failure, never "just not yet" —
  // which is also what a 1ms-and-done cycle turned out to mean before this
  // fix: readMeasurement() itself was returning false near-instantly for
  // "not ready," and every one of those was being miscounted as a failure.
  bool co2DataReady = false, co2Ok = false;
  unsigned long scdMs = 0;
  float co2 = 0, scdHumidity = 0, scdTempC = 0;
  if (scd41ReadyLocal) {
    co2DataReady = scd41.getDataReadyStatus();
    if (co2DataReady) {
      unsigned long start = millis();
      co2Ok = scd41.readMeasurement();
      scdMs = millis() - start;
      // getHumidity()/getTemperature() read back the SAME measurement
      // readMeasurement() just cached (the SCD4x measures its own onboard
      // RH and temperature internally, for its own CO2 compensation) — no
      // extra I2C transaction, so both are "free" alongside the CO2 read.
      // Most zones have no BME680 at all (see envSensors.js's header on
      // the server) — this is their ONLY source of real humidity/
      // temperature readings, not a fallback for a "nice to have."
      if (co2Ok) { co2 = (float)scd41.getCO2(); scdHumidity = scd41.getHumidity(); scdTempC = scd41.getTemperature(); }
    }
  }

  unsigned long now = millis();
  unsigned long bmeFailStreakNow = 0, scd41FailStreakNow = 0;
  bool restartScd41 = false, scd41TimedOut = false;
  unsigned long scd41SilentMs = 0;
  critical_section_enter_blocking(&sharedLock);
  if (bmeReadyLocal) {
    climateState.lastBmeReadMs = bmeMs;
    if (bmeOk) {
      climateState.bmeOk = true;
      climateState.bmeFailStreak = 0;
      climateState.tempF = tempF; climateState.pressureHpa = pressureHpa; climateState.voc = voc;
      climateState.lastGoodBmeAtMs = now;
      // BME680 wins whenever this node actually has one — it's the more
      // dedicated humidity sensor of the two chips (see readEnvironment()
      // never combining both; this is where that single-source guarantee
      // actually gets decided).
      climateState.humidity = humidity;
      climateState.humidityOk = true;
      climateState.lastGoodHumidityAtMs = now;
      climateState.tempOk = true;
      climateState.lastGoodTempAtMs = now;
    } else {
      climateState.bmeOk = false;
      climateState.bmeFailTotal++;
      climateState.bmeFailStreak++;
    }
    bmeFailStreakNow = climateState.bmeFailStreak;
  }
  // No data-ready yet is NOT a failure on its own — the chip only
  // produces a new sample every ~5s, so this holds the last known-good
  // value/staleness clock for a few of those cycles without complaint.
  // BUT "not ready" and "not THERE" look identical through this API:
  // getDataReadyStatus() returns the same plain `false` whether the chip
  // is mid-cycle or has been physically removed/disconnected — the
  // library has no separate "I2C comm failure" signal here. Real
  // production case (2026-10-17): yanking a working SCD41 out of a live
  // node left co2Ok/tempOk/humidityOk stuck true FOREVER, since this
  // branch was never entered again to ever clear them — every report
  // kept re-sending the last cached reading with a fresh timestamp,
  // which never aged into "stale" on the Pi side despite the sensor
  // being gone. SCD41_READ_TIMEOUT_MS below is the fix: "not ready" is
  // only ever benign for a FEW missed cycles — comfortably longer than
  // the ~5s norm, but once it's been silent far longer than that with at
  // least one real success already on record, treat it as a genuine
  // failure instead of holding stale data open-endedly. Gated on
  // lastGoodCo2AtMs != 0 so a node that's never had its FIRST real
  // reading yet (e.g. still warming up right after boot) isn't
  // mistakenly flagged before it's had a fair chance.
  if (scd41ReadyLocal && co2DataReady) {
    climateState.lastScd41ReadMs = scdMs;
    if (co2Ok) {
      climateState.co2Ok = true;
      climateState.scd41FailStreak = 0;
      climateState.co2 = co2;
      climateState.lastGoodCo2AtMs = now;
      // Only when this node has no BME680 at all — see above.
      if (!bmeReadyLocal) {
        climateState.humidity = scdHumidity;
        climateState.humidityOk = true;
        climateState.lastGoodHumidityAtMs = now;
        climateState.tempF = scdTempC * 9.0 / 5.0 + 32.0;
        climateState.tempOk = true;
        climateState.lastGoodTempAtMs = now;
      }
    } else {
      climateState.co2Ok = false;
      climateState.scd41FailTotal++;
      climateState.scd41FailStreak++;
    }
  } else if (scd41ReadyLocal && climateState.lastGoodCo2AtMs != 0
             && now - climateState.lastGoodCo2AtMs > SCD41_READ_TIMEOUT_MS) {
    // Deliberately NOT counted in scd41FailStreak: this condition stays
    // true on every 2s cycle, so counting it fired i2cBusRecovery() every
    // cycle forever, and a bus recovery can't help anyway — an SCD41 that
    // browned out/reset has simply stopped measuring and needs its
    // periodic measurement restarted, which is what this does instead.
    scd41TimedOut = true;
    climateState.co2Ok = false;
    if (!bmeReadyLocal) { climateState.humidityOk = false; climateState.tempOk = false; }
    if (now - lastScd41RestartAtMs >= SCD41_READ_TIMEOUT_MS) {
      lastScd41RestartAtMs = now;
      climateState.scd41FailTotal++;
      restartScd41 = true;
      scd41SilentMs = now - climateState.lastGoodCo2AtMs;
    }
  }
  scd41FailStreakNow = climateState.scd41FailStreak;
  critical_section_exit(&sharedLock);

  // Publish what the REPORT carries — Core.h's readings, which lock
  // themselves, so this stays outside sharedLock. Same choices as the
  // bookkeeping above: BME680 wins temp/humidity whenever present, and a
  // failed BME680 read drops pressure/VOC but keeps the last temp/humidity.
  if (bmeReadyLocal) {
    if (bmeOk) {
      readings.set(SENSOR_PRESSURE, pressureHpa, SOURCE_LOCAL);
      readings.set(SENSOR_VOC, voc, SOURCE_LOCAL);
      readings.set(SENSOR_TEMPERATURE, tempF, SOURCE_LOCAL);
      readings.set(SENSOR_HUMIDITY, humidity, SOURCE_LOCAL);
    } else {
      readings.invalidate(SENSOR_PRESSURE, SOURCE_LOCAL);
      readings.invalidate(SENSOR_VOC, SOURCE_LOCAL);
    }
  }
  if (scd41ReadyLocal && co2DataReady) {
    if (co2Ok) {
      readings.set(SENSOR_CO2, co2, SOURCE_LOCAL);
      if (!bmeReadyLocal) {
        readings.set(SENSOR_HUMIDITY, scdHumidity, SOURCE_LOCAL);
        readings.set(SENSOR_TEMPERATURE, scdTempC * 9.0 / 5.0 + 32.0, SOURCE_LOCAL);
      }
    } else {
      readings.invalidate(SENSOR_CO2, SOURCE_LOCAL);
    }
  } else if (scd41TimedOut) {
    readings.invalidate(SENSOR_CO2, SOURCE_LOCAL);
    if (!bmeReadyLocal) {
      readings.invalidate(SENSOR_HUMIDITY, SOURCE_LOCAL);
      readings.invalidate(SENSOR_TEMPERATURE, SOURCE_LOCAL);
    }
  }

  if (bmeReadyLocal && !bmeOk) logLine("[RS485 Node] BME680 read failed (%lums, streak %lu)", bmeMs, bmeFailStreakNow);
  if (scd41ReadyLocal && co2DataReady && !co2Ok) logLine("[RS485 Node] SCD41 read failed (%lums, streak %lu)", scdMs, scd41FailStreakNow);
  if (restartScd41) {
    bool restarted = scd41.stopPeriodicMeasurement() && scd41.startPeriodicMeasurement();
    logLine("[RS485 Node] SCD41 no data %lus, restart %s", scd41SilentMs / 1000, restarted ? "sent" : "FAILED (no I2C ACK)");
  }

  if (bmeFailStreakNow >= I2C_FAIL_RECOVERY_THRESHOLD || scd41FailStreakNow >= I2C_FAIL_RECOVERY_THRESHOLD) i2cBusRecovery();
}

class ClimateSensors : public Module {
 public:
  ClimateSensors(int sdaPin, int sclPin) { climateSdaPin = sdaPin; climateSclPin = sclPin; }
  uint8_t typeId() const override { return MODULE_CLIMATE; }

  void begin1() override {
    // Wire (i2c0) is ALWAYS brought up by this module — the node's
    // general-purpose I2C0 bus, independent of the dial entirely (that's
    // DialBridge, on its own separate i2c1 peripheral, so it never has to
    // share, or compete for, this bus).
    Wire.setSDA(climateSdaPin);
    Wire.setSCL(climateSclPin);
    Wire.begin();

    bool bmeOk = bme.begin();
    if (bmeOk) {
      bme.setTemperatureOversampling(BME680_OS_8X);
      bme.setHumidityOversampling(BME680_OS_2X);
      bme.setPressureOversampling(BME680_OS_4X);
      bme.setIIRFilterSize(BME680_FILTER_SIZE_3);
      bme.setGasHeater(320, 150); // 320°C for 150ms, standard BSEC-independent profile
    } else {
      logLine("[RS485 Node] BME680 not found.");
    }

    // Probed on every node with this module — a missing chip just doesn't
    // answer, which is also what a dial-relay build looks like.
    bool scdOk = scd41.begin();
    if (!scdOk) {
      logLine("[RS485 Node] No SCD41 on i2c0 (none, or relayed by the dial).");
    } else {
      // begin() only initializes the sensor — it doesn't start sampling.
      // Without this, readMeasurement() always returns false (no new data
      // ready) and CO2 never makes it into a REPORT.
      scd41.startPeriodicMeasurement();
    }

    critical_section_enter_blocking(&sharedLock);
    climateState.bmeReady = bmeOk;
    climateState.scd41Ready = scdOk;
    critical_section_exit(&sharedLock);

    // Whatever this board's own chips supply outranks a dial's relay.
    if (bmeOk) {
      readings.claim(SENSOR_TEMPERATURE, SOURCE_LOCAL);
      readings.claim(SENSOR_HUMIDITY, SOURCE_LOCAL);
      readings.claim(SENSOR_PRESSURE, SOURCE_LOCAL);
      readings.claim(SENSOR_VOC, SOURCE_LOCAL);
    }
    if (scdOk) {
      readings.claim(SENSOR_CO2, SOURCE_LOCAL);
      if (!bmeOk) {
        readings.claim(SENSOR_TEMPERATURE, SOURCE_LOCAL);
        readings.claim(SENSOR_HUMIDITY, SOURCE_LOCAL);
      }
    }
  }

  void loop1() override {
    if (millis() - lastSensorReadAttempt >= SENSOR_READ_INTERVAL_MS) {
      lastSensorReadAttempt = millis();
      readClimateSensors();
    }
  }

  uint8_t capabilities() override {
    critical_section_enter_blocking(&sharedLock);
    bool scd = climateState.scd41Ready;
    critical_section_exit(&sharedLock);
    return scd ? CAP_SCD41 : 0;
  }

  void printDiagnostics() override {
    ClimateState s;
    critical_section_enter_blocking(&sharedLock);
    s = climateState;
    critical_section_exit(&sharedLock);
    unsigned long now = millis();
    diagPrint("[RS485 Node] diag: bme(ready=%d ok=%d fail=%lu streak=%lu lastReadMs=%lu staleMs=%lu)",
      s.bmeReady, s.bmeOk, s.bmeFailTotal, s.bmeFailStreak, s.lastBmeReadMs,
      s.lastGoodBmeAtMs ? now - s.lastGoodBmeAtMs : 0);
    diagPrint("[RS485 Node] diag: scd41(ready=%d ok=%d fail=%lu streak=%lu lastReadMs=%lu staleMs=%lu) i2cRecoveries=%lu",
      s.scd41Ready, s.co2Ok, s.scd41FailTotal, s.scd41FailStreak, s.lastScd41ReadMs,
      s.lastGoodCo2AtMs ? now - s.lastGoodCo2AtMs : 0, s.i2cRecoveries);
  }
};
