/**
 * Static Pressure Autopilot + Filter Gauge
 * ─────────────────────────────────────────────────────────────────
 * Reads two Sensirion SDP810-500Pa differential pressure sensors mounted at
 * the air handler and uses them for two things:
 *
 *   1. Fan step autopilot (cooling) — picks Low / Medium / Turbo from LIVE
 *      duct static pressure, not from which zones happen to be calling.
 *   2. Filter gauge — how loaded the filter is, 0% (new) → 100% (change it).
 *
 * ── The three fan steps (ACiQ-48-AHD on 24V, SW3-4 ON = Turbo on Y2) ─────
 *   Low     Y1 + DH cut     display 04   1,094 + 20·ch23 CFM (894 at −10)
 *   Medium  Y1              display 02   1,282 + 20·ch23 CFM (1,082 at −10)
 *   Turbo   Y1 + Y2         display 03   1,600 + 20·ch23 CFM (1,400 at −10)
 * `ch23` is the air handler's Channel 23 airflow trim, set once by hand
 * from the handheld TESP test — see the guide. It only feeds the step-up
 * math below, it doesn't change anything on the equipment.
 *
 * ── Pressure ports / sensors ─────────────────────────────────────────────
 *   S  supply plenum, 6-12" past the air handler, before the zone dampers
 *   R  between the filter and the air handler (blower side of the filter)
 *   F  return duct, ~6" upstream of the filter (room side)
 *   Sensor A ("tesp")   + = S, − = R   → total external static pressure
 *   Sensor B ("filter") + = F, − = R   → pressure drop across the filter
 *   The two R tubes are teed together. Both sensors read POSITIVE with the
 *   blower running — if one reads negative its tubes are swapped (or flip
 *   `invert` for it in settings).
 *   Duct static = A − B = everything except the filter. That's what the
 *   autopilot steers on, so a loading filter never changes which step it
 *   picks — the filter gets its own gauge instead.
 *
 * ── I2C (Pi 4) ────────────────────────────────────────────────────────────
 * Both sensors have the same fixed address (0x25), so each gets its own
 * bus — and neither shares /dev/i2c-1 with the relay boards, so a bad
 * sensor cable can never hang the bus the dampers and air handler live on.
 * /boot/firmware/config.txt (or /boot/config.txt on older images):
 *     dtoverlay=i2c4,pins_8_9,baudrate=50000      # Sensor A → /dev/i2c-4
 *     dtoverlay=i2c5,pins_12_13,baudrate=50000    # Sensor B → /dev/i2c-5
 * GPIO 8/9 (pins 24/21) and 12/13 (pins 32/33) — chosen because the
 * default pins for i2c3/i2c4/i2c6 collide with the fault LEDs (GPIO 5/6)
 * and the PIR (GPIO 22). 4.7kΩ pull-ups to 3V3 on each SDA/SCL line
 * (these buses have no on-board pull-ups). 50 kHz for the ~5 ft run.
 *
 * ── 24V wiring (AIR_HANDLER_BOARD 0x21, see thermostat.js) ──────────────
 *   CH3 (Y1)  COM = R (unchanged)        NO → AHU Y1  AND → CH8 COM
 *   CH8 (DH cut, new)  COM ← CH3 NO      NC → node N
 *   node N → AHU DH,  and → CH5 COM      (R jumper REMOVED from CH5 COM)
 *   CH5 (Y2)  COM ← N                    NO → AHU Y2 (unchanged)
 * CH8 energized = DH loses 24V = Low. It also starves CH5's COM, so "Y2
 * with DH cut" (the coil-icing combo, display 05) is impossible in
 * hardware, not just in this file. CH8 at rest = Medium-or-Turbo exactly
 * like before this existed. AHU DIP S4-2 must be ON for DH to do anything.
 *
 * ── Modes ─────────────────────────────────────────────────────────────────
 *   off     Original behavior: Y2 on thermostat.js's 20-minute stage-2
 *           timer, CH8 never touched. Sensors + filter gauge still run.
 *           The default, so deploying this changes nothing until the
 *           hardware is in and someone opts in.
 *   manual  You pick the step (commissioning, testing). Safety still applies.
 *   auto    The autopilot below.
 *
 * ── Autopilot rules (cooling) ─────────────────────────────────────────────
 * Every call starts on Low. All readings are 60 s averages. Nothing is
 * decided while a damper is moving, for 60 s after one stops, or for 3 min
 * after any step change. A condition must then hold for 2 min:
 *   step up    if duct static ≤ (B + 0.05) ÷ M   (M = (next CFM ÷ this CFM)²,
 *              i.e. the predicted static on the next step stays within
 *              0.05" of the all-zones-on-Turbo baseline B)
 *   step down  if duct static > B + 0.12
 * B is captured once with "Set baseline" (all four zones, Turbo, clean
 * filter). The barometric dump is weighted to open at ≈ B + 0.15 — above
 * both thresholds, so on Medium/Turbo the autopilot backs off before the
 * dump opens; on Low there's nothing lower and the dump takes the excess.
 * Safety (auto AND manual): TESP over maxTespIn (0.80") for 1 min → one
 * step down, capped there for the rest of the call, push alert.
 * Sensor problem in auto → hold Medium (= the old behavior) + fault.
 *
 * Heat-pump heating: DH only matters in cooling, so Low isn't used. The
 * 20-minute stage-2 timer still decides when Y2 is WANTED; in auto mode the
 * same pressure rules decide whether the ducts can TAKE it.
 */

const moment = require('moment');
const settingsSvc = require('./settings');
const { sendPush } = require('./mail');

const IN_WC_PA = 249.089;          // 1 in. w.c. in Pa
const SDP_ADDR = 0x25;             // SDP8xx fixed I2C address
const CMD_START_DP_AVG = 0x3615;   // continuous, differential pressure temp-comp, average till read
const CMD_STOP = 0x3ff9;           // stop continuous measurement
const FULL_SCALE_IN = 500 / IN_WC_PA; // SDP810-500Pa range, ≈ 2.0"

const POLL_MS = 2000;
const AVG_WINDOW_MS = 60 * 1000;
const MIN_SAMPLES = 20;            // of the ~30 a 60 s window holds at 2 s
const STALE_MS = 10 * 1000;

const STEP_SETTLE_MS = 3 * 60 * 1000;
const DAMPER_SETTLE_MS = 60 * 1000;
const HOLD_MS = 2 * 60 * 1000;
const SAFETY_HOLD_MS = 60 * 1000;
const FILTER_LEARN_MS = 5 * 60 * 1000;
const FILTER_READ_MS = 3 * 60 * 1000;
const TUBE_CHECK_AFTER_MS = 2 * 60 * 1000;

const UP_MARGIN_IN = 0.05;
const DOWN_MARGIN_IN = 0.12;
const DUMP_MARGIN_IN = 0.15;
const FILTER_AGE_ALERT_DAYS = 90;
const HISTORY_DAYS = 400;

const STEPS = ['Low', 'Medium', 'Turbo'];

const DEFAULTS = {
  mode: 'off',              // 'off' | 'manual' | 'auto'
  manualStep: 'Medium',
  ch23: -10,
  maxTespIn: 0.80,
  baselineIn: null,
  baselineSetAt: null,
  filter: {
    installedAt: null,
    changeRatio: 2,         // "change when the drop doubles" — adjustable
    newDp: { Low: null, Medium: null, Turbo: null },
    alerted80: false,
    alerted100: false,
    alertedAge: false,
  },
  sensors: {
    tesp:   { bus: 4, invert: false },
    filter: { bus: 5, invert: false },
  },
};

// ── Settings ────────────────────────────────────────────────────────────────
function getSettings() {
  const stored = settingsSvc.get()?.staticPressure || {};
  return {
    ...DEFAULTS,
    ...stored,
    filter: {
      ...DEFAULTS.filter,
      ...(stored.filter || {}),
      newDp: { ...DEFAULTS.filter.newDp, ...(stored.filter?.newDp || {}) },
    },
    sensors: {
      tesp:   { ...DEFAULTS.sensors.tesp,   ...(stored.sensors?.tesp || {}) },
      filter: { ...DEFAULTS.sensors.filter, ...(stored.sensors?.filter || {}) },
    },
  };
}

async function saveSettings(next) {
  await settingsSvc.updateSetting('staticPressure', next);
}

function stepCfm(ch23) {
  const d = 20 * ch23;
  return { Low: 1094 + d, Medium: 1282 + d, Turbo: 1600 + d };
}

function thresholdsFor(s) {
  if (typeof s.baselineIn !== 'number') return null;
  const cfm = stepCfm(s.ch23);
  const m1 = (cfm.Medium / cfm.Low) ** 2;
  const m2 = (cfm.Turbo / cfm.Medium) ** 2;
  const B = s.baselineIn;
  return {
    baselineIn: B,
    upFromLowIn: (B + UP_MARGIN_IN) / m1,
    upFromMediumIn: (B + UP_MARGIN_IN) / m2,
    downAboveIn: B + DOWN_MARGIN_IN,
    dumpTargetIn: B + DUMP_MARGIN_IN,
    m1, m2,
    // Lowest duct static each step can legitimately read: all four zones
    // open is the least-restrictive the ducts ever get, and static scales
    // with airflow². Reading well under this means a tube is off.
    minPlausibleIn: Object.fromEntries(STEPS.map(st => [st, B * (cfm[st] / cfm.Turbo) ** 2])),
  };
}

// ── Sensor driver (SDP810 over i2c-bus) ─────────────────────────────────────
function crc8(b0, b1) {
  let crc = 0xff;
  for (const byte of [b0, b1]) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) crc = crc & 0x80 ? ((crc << 1) ^ 0x31) & 0xff : (crc << 1) & 0xff;
  }
  return crc;
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

class Sdp810 {
  constructor(name, busNumber) {
    this.name = name;
    this.busNumber = busNumber;
    this.bus = null;
    this.errors = 0;
    this.retryAt = 0;
    this.lastError = null;
  }

  async open() {
    let i2c;
    try { i2c = require('i2c-bus'); } catch { throw new Error('i2c-bus unavailable (expected off the Pi)'); }
    this.bus = await i2c.openPromisified(this.busNumber);
    // Stop first: if the sensor is still in continuous mode from before a
    // restart, a second start command is NACKed.
    try { await this.bus.i2cWrite(SDP_ADDR, 2, Buffer.from([CMD_STOP >> 8, CMD_STOP & 0xff])); } catch { /* not running — fine */ }
    await sleep(2);
    await this.bus.i2cWrite(SDP_ADDR, 2, Buffer.from([CMD_START_DP_AVG >> 8, CMD_START_DP_AVG & 0xff]));
    await sleep(25);
    console.log(`[StaticPressure] ${this.name} sensor started on /dev/i2c-${this.busNumber}.`);
  }

  async close() {
    try { await this.bus?.close(); } catch { /* ignore */ }
    this.bus = null;
  }

  // Returns pressure in Pa, or throws.
  async read() {
    if (!this.bus) {
      if (Date.now() < this.retryAt) throw new Error(this.lastError || 'not open');
      try {
        await this.open();
      } catch (e) {
        await this.close();
        this.retryAt = Date.now() + 10000;
        throw e;
      }
    }
    try {
      const buf = Buffer.alloc(9);
      const { bytesRead } = await this.bus.i2cRead(SDP_ADDR, 9, buf);
      if (bytesRead !== 9) throw new Error(`short read (${bytesRead} bytes)`);
      for (const i of [0, 3, 6]) {
        if (crc8(buf[i], buf[i + 1]) !== buf[i + 2]) throw new Error('CRC mismatch');
      }
      const scale = buf.readUInt16BE(6);
      if (!scale) throw new Error('zero scale factor');
      this.errors = 0;
      return buf.readInt16BE(0) / scale;
    } catch (e) {
      this.errors += 1;
      if (this.errors >= 5) { // re-init from scratch on the next poll
        await this.close();
        this.errors = 0;
      }
      throw e;
    }
  }
}

// ── Simulator (STATIC_PRESSURE_SIM=1) ───────────────────────────────────────
// A small duct model so the whole loop (and the web card) can be exercised
// off the Pi. Design CFMs are rough values from the airflow plan and only
// matter here. Supply static scales with (airflow ÷ open design airflow)²;
// the dump caps it a little above where it opens.
const SIM_DESIGN_CFM = { upstairs: 575, downstairs: 305, 'primary-suite': 300, office: 230 };
function simulate() {
  const s = getSettings();
  const step = ctl.step;
  if (!step) return { tespIn: 0, filterIn: 0 };
  const q = stepCfm(s.ch23)[step];
  const open = hvac.zones.reduce((sum, z) => sum + (SIM_DESIGN_CFM[z.id] || 300) * (z.damperPercent / 100), 0);
  let supply = open > 0 ? 0.25 * (q / open) ** 2 : 2;
  const dumpOpens = 0.441;
  if (supply > dumpOpens) supply = dumpOpens + (supply - dumpOpens) * 0.15;
  const ret = 0.07 * (q / 1400) ** 2;
  const filt = 0.15 * (q / 1400) ** 1.6 * Number(process.env.STATIC_PRESSURE_SIM_FILTER_LOAD || 1);
  const noise = () => (Math.random() - 0.5) * 0.006;
  return { tespIn: supply + ret + filt + noise(), filterIn: filt + noise() };
}

// ── Runtime state ───────────────────────────────────────────────────────────
const SIM = process.env.STATIC_PRESSURE_SIM === '1';
let sensorA = null;
let sensorB = null;
let pollTimer = null;
let polling = false;

const samples = []; // { t, tesp: number|null, filter: number|null } in inches
const sensorStatus = {
  tesp:   { ok: false, lastReadAt: 0, lastError: null, lastValueIn: null },
  filter: { ok: false, lastReadAt: 0, lastError: null, lastValueIn: null },
};

// Pushed in by thermostat.js every tick — see setHvacContext().
let hvac = { zones: [], dampersBusy: false, lastDamperActivityMs: 0, updatedAt: 0 };

// Autopilot state for the current compressor run.
const ctl = {
  running: false, runningSince: 0, heating: false,
  step: null, stepSince: 0, allowed: [],
  upSince: null, downSince: null, safetySince: null, tubeSince: null,
  capIndex: 2, safetyAlerted: false, tubeFault: false,
  reason: 'Idle',
};

let filterStatus = { pct: null, step: null, at: 0 };
const faultState = { sensorAlerted: false };
let history = [];
let historyDirty = false;
let lastHistoryFlush = 0;
let lastTickAt = 0;

function round(v, d = 3) { return v == null ? null : Math.round(v * 10 ** d) / 10 ** d; }

function pushSample(t, tesp, filter) {
  samples.push({ t, tesp, filter });
  const cutoff = t - AVG_WINDOW_MS - 5000;
  while (samples.length && samples[0].t < cutoff) samples.shift();
}

function averages(now = Date.now()) {
  const win = samples.filter(x => x.t >= now - AVG_WINDOW_MS);
  const vals = key => win.map(x => x[key]).filter(v => typeof v === 'number');
  const mean = arr => arr.reduce((a, b) => a + b, 0) / arr.length;
  const a = vals('tesp');
  const b = vals('filter');
  const lastOk = key => {
    for (let i = samples.length - 1; i >= 0; i--) if (typeof samples[i][key] === 'number') return samples[i].t;
    return 0;
  };
  const tespOk = a.length >= MIN_SAMPLES && now - lastOk('tesp') <= STALE_MS;
  const filterOk = b.length >= MIN_SAMPLES && now - lastOk('filter') <= STALE_MS;
  const tespIn = a.length ? mean(a) : null;
  const filterIn = b.length ? mean(b) : null;
  return {
    tespIn, filterIn,
    ductIn: tespIn != null && filterIn != null ? tespIn - filterIn : null,
    tespOk, filterOk,
    ok: tespOk && filterOk,
  };
}

async function readOne(sensor, key, invert) {
  const st = sensorStatus[key];
  try {
    let v;
    if (SIM) {
      v = simulate()[key === 'tesp' ? 'tespIn' : 'filterIn'];
    } else {
      v = (await sensor.read()) / IN_WC_PA;
    }
    if (invert) v = -v;
    if (Math.abs(v) >= FULL_SCALE_IN * 0.98) throw new Error('reading at full scale');
    st.ok = true;
    st.lastReadAt = Date.now();
    st.lastError = null;
    st.lastValueIn = v;
    return v;
  } catch (e) {
    st.ok = false;
    st.lastError = e.message;
    return null;
  }
}

async function poll() {
  if (polling) return;
  polling = true;
  try {
    const s = getSettings();
    const [a, b] = await Promise.all([
      readOne(sensorA, 'tesp', s.sensors.tesp.invert),
      readOne(sensorB, 'filter', s.sensors.filter.invert),
    ]);
    const now = Date.now();
    pushSample(now, a, b);
    if (ctl.running && typeof a === 'number') {
      const day = todayEntry();
      if (day.tespMaxIn == null || a > day.tespMaxIn) { day.tespMaxIn = round(a); historyDirty = true; }
    }
  } finally {
    polling = false;
  }
}

// ── HVAC context from thermostat.js ─────────────────────────────────────────
// zones: [{ id, label, calling, damperPercent, damperMoving, balancePercent }]
function setHvacContext(ctx) {
  hvac = { ...hvac, ...ctx, updatedAt: Date.now() };
}

function dampersQuiet(now) {
  return !hvac.dampersBusy && now - (hvac.lastDamperActivityMs || 0) >= DAMPER_SETTLE_MS;
}

// ── Autopilot ───────────────────────────────────────────────────────────────
function allowedSteps(mode, heating, timerStage2) {
  if (!heating) return STEPS.slice();
  if (mode === 'manual') return ['Medium', 'Turbo'];
  return timerStage2 ? ['Medium', 'Turbo'] : ['Medium'];
}

function clampStep(step, allowed, capIndex) {
  let i = Math.min(STEPS.indexOf(step), capIndex);
  while (i >= 0 && !allowed.includes(STEPS[i])) i--;
  if (i < 0) return allowed[0];
  return STEPS[i];
}

function setStep(step, now, reason) {
  if (step !== ctl.step) {
    if (ctl.step) console.log(`[StaticPressure] Fan step ${ctl.step} -> ${step} (${reason})`);
    ctl.step = step;
    ctl.stepSince = now;
    ctl.upSince = null;
    ctl.downSince = null;
    ctl.safetySince = null;
  }
  ctl.reason = reason;
}

function nextLower(step) {
  const i = STEPS.indexOf(step);
  for (let j = i - 1; j >= 0; j--) if (ctl.allowed.includes(STEPS[j])) return STEPS[j];
  return null;
}

function nextHigher(step) {
  const i = STEPS.indexOf(step);
  for (let j = i + 1; j <= ctl.capIndex; j++) if (ctl.allowed.includes(STEPS[j])) return STEPS[j];
  return null;
}

function decide(s, now) {
  const avg = averages(now);
  const th = thresholdsFor(s);
  const sinceStep = now - ctl.stepSince;

  // Starting step for a fresh call: Low in cooling, Medium in heating.
  if (!ctl.step) {
    const start = s.mode === 'manual' ? s.manualStep : ctl.allowed[0];
    setStep(clampStep(start, ctl.allowed, ctl.capIndex), now, 'Call started');
  }
  if (s.mode === 'manual') {
    setStep(clampStep(s.manualStep, ctl.allowed, ctl.capIndex), now,
      ctl.capIndex < 2 && STEPS.indexOf(s.manualStep) > ctl.capIndex ? 'Manual (capped by safety)' : 'Manual');
  } else {
    const clamped = clampStep(ctl.step, ctl.allowed, ctl.capIndex);
    if (clamped !== ctl.step) setStep(clamped, now, 'Step not available right now');
  }

  // Tube-off check: duct static far below the least it can ever be on this step.
  let tubeProblem = false;
  if (avg.ok && sinceStep >= TUBE_CHECK_AFTER_MS) {
    if (avg.filterIn < -0.02) tubeProblem = true; // R tube off makes the filter read negative
    if (avg.tespIn < 0.05) tubeProblem = true;
    if (th && avg.ductIn < 0.6 * th.minPlausibleIn[ctl.step]) tubeProblem = true; // S tube off
  }
  if (tubeProblem) { ctl.tubeSince ??= now; } else { ctl.tubeSince = null; }
  ctl.tubeFault = ctl.tubeSince != null && now - ctl.tubeSince >= HOLD_MS;

  // Safety, both modes: TESP over the limit for a minute → one step down,
  // capped there for the rest of this call.
  if (avg.tespOk && avg.tespIn > s.maxTespIn && sinceStep >= SAFETY_HOLD_MS) {
    ctl.safetySince ??= now;
    if (now - ctl.safetySince >= SAFETY_HOLD_MS) {
      const lower = nextLower(ctl.step);
      if (lower) {
        ctl.capIndex = STEPS.indexOf(lower);
        setStep(lower, now, `TESP ${avg.tespIn.toFixed(2)}" over the ${s.maxTespIn.toFixed(2)}" limit`);
      }
      if (!ctl.safetyAlerted) {
        ctl.safetyAlerted = true;
        sendPush(
          `Air handler total static pressure is ${avg.tespIn.toFixed(2)}" w.c., over the ${s.maxTespIn.toFixed(2)}" limit. ` +
          (lower ? `Dropped the blower to ${lower} for the rest of this call.` : `Already on the lowest step — check the filter and dampers.`),
          'HVAC: High Static Pressure'
        );
      }
    }
  } else {
    ctl.safetySince = null;
  }

  if (s.mode !== 'auto') return;

  if (!avg.ok || ctl.tubeFault) {
    setStep(clampStep('Medium', ctl.allowed, ctl.capIndex), now,
      ctl.tubeFault ? 'Readings look like a tube is off — holding Medium' : 'No sensor readings — holding Medium');
    ctl.upSince = null; ctl.downSince = null;
    return;
  }
  if (!th) {
    setStep(clampStep('Medium', ctl.allowed, ctl.capIndex), now, 'No baseline yet — holding Medium');
    return;
  }
  if (!dampersQuiet(now)) {
    ctl.upSince = null; ctl.downSince = null;
    ctl.reason = 'Waiting for dampers to settle';
    return;
  }
  if (sinceStep < STEP_SETTLE_MS) {
    ctl.upSince = null; ctl.downSince = null;
    ctl.reason = `Settling on ${ctl.step}`;
    return;
  }

  const d = avg.ductIn;
  const lower = nextLower(ctl.step);
  const higher = nextHigher(ctl.step);

  if (lower && d > th.downAboveIn) {
    ctl.upSince = null;
    ctl.downSince ??= now;
    if (now - ctl.downSince >= HOLD_MS) {
      setStep(lower, now, `Duct static ${d.toFixed(2)}" over ${th.downAboveIn.toFixed(2)}"`);
    } else {
      ctl.reason = `Too tight (${d.toFixed(2)}") — stepping down soon`;
    }
    return;
  }
  ctl.downSince = null;

  const upAt = ctl.step === 'Low' ? th.upFromLowIn : th.upFromMediumIn;
  if (higher && d <= upAt) {
    ctl.upSince ??= now;
    if (now - ctl.upSince >= HOLD_MS) {
      setStep(higher, now, `Duct static ${d.toFixed(2)}" ≤ ${upAt.toFixed(2)}" — room to go up`);
    } else {
      ctl.reason = `Room to grow (${d.toFixed(2)}") — stepping up soon`;
    }
    return;
  }
  ctl.upSince = null;
  ctl.reason = `Holding ${ctl.step} (duct static ${d.toFixed(2)}")`;
}

// Called by thermostat.js every time it sets the compressor outputs.
// Returns which of the two extra outputs should be on.
function resolveOutputs({ compressorOn, heating, timerStage2, now = Date.now() }) {
  const s = getSettings();
  accountRuntime(now);

  if (!compressorOn) {
    if (ctl.running) console.log('[StaticPressure] Call ended.');
    ctl.running = false;
    ctl.step = null;
    ctl.reason = 'Idle';
    return { y2: false, dhCut: false };
  }

  if (!ctl.running) {
    Object.assign(ctl, {
      running: true, runningSince: now, step: null, stepSince: now,
      upSince: null, downSince: null, safetySince: null, tubeSince: null,
      capIndex: 2, safetyAlerted: false, tubeFault: false,
    });
  }
  ctl.heating = !!heating;

  if (s.mode === 'off') {
    ctl.allowed = ['Medium', 'Turbo'];
    setStep(timerStage2 ? 'Turbo' : 'Medium', now, 'Autopilot off — 20-minute stage-2 timer');
  } else {
    ctl.allowed = allowedSteps(s.mode, ctl.heating, timerStage2);
    decide(s, now);
  }

  updateFilter(s, now);
  updateFaultAlerts(s, now);
  return { y2: ctl.step === 'Turbo', dhCut: ctl.step === 'Low' };
}

// ── Filter gauge ────────────────────────────────────────────────────────────
function filterPctFor(s, step, dpIn) {
  const n = s.filter.newDp?.[step];
  if (!(n > 0) || !(s.filter.changeRatio > 1)) return null;
  return Math.max(0, ((dpIn - n) / (n * (s.filter.changeRatio - 1))) * 100);
}

function updateFilter(s, now) {
  if (!ctl.running || !ctl.step || !s.filter.installedAt) return;
  const avg = averages(now);
  if (!avg.filterOk || ctl.tubeFault) return;
  const steady = now - ctl.stepSince;

  if (s.filter.newDp[ctl.step] == null && steady >= FILTER_LEARN_MS && dampersQuiet(now) && avg.filterIn > 0.01) {
    const next = { ...s, filter: { ...s.filter, newDp: { ...s.filter.newDp, [ctl.step]: round(avg.filterIn) } } };
    console.log(`[StaticPressure] Learned new-filter drop on ${ctl.step}: ${avg.filterIn.toFixed(3)}"`);
    saveSettings(next).catch(e => console.error('[StaticPressure] Save failed:', e.message));
    return;
  }

  if (steady < FILTER_READ_MS) return;
  const pct = filterPctFor(s, ctl.step, avg.filterIn);
  if (pct == null) return;
  filterStatus = { pct, step: ctl.step, at: now };
  const day = todayEntry();
  day.filterPct = round(pct, 1);
  historyDirty = true;

  const f = s.filter;
  const flags = {};
  if (pct >= 100 && !f.alerted100) {
    flags.alerted100 = true; flags.alerted80 = true;
    sendPush(`The air filter is at ${Math.round(pct)}% — time to change it. Press "New filter installed" on the Thermostat page after.`, 'HVAC: Change Filter');
  } else if (pct >= 80 && !f.alerted80) {
    flags.alerted80 = true;
    sendPush(`The air filter is at ${Math.round(pct)}%. Good time to order a replacement.`, 'HVAC: Filter Getting Dirty');
  }
  if (Object.keys(flags).length) {
    saveSettings({ ...s, filter: { ...f, ...flags } }).catch(e => console.error('[StaticPressure] Save failed:', e.message));
  }
}

function filterAgeDays(s, now = Date.now()) {
  return s.filter.installedAt ? (now - s.filter.installedAt) / 86400000 : null;
}

// ── Faults / alerts ─────────────────────────────────────────────────────────
function getFaults() {
  const s = getSettings();
  const faults = [];
  if (s.mode !== 'off') {
    const avg = averages();
    if (!avg.tespOk) faults.push({ id: 'static-sensor-tesp', message: `Static pressure sensor A (TESP) not reading: ${sensorStatus.tesp.lastError || 'no data'}` });
    if (!avg.filterOk) faults.push({ id: 'static-sensor-filter', message: `Static pressure sensor B (filter) not reading: ${sensorStatus.filter.lastError || 'no data'}` });
    if (ctl.tubeFault) faults.push({ id: 'static-tube', message: 'Static pressure readings look like a tube came off — autopilot is holding Medium' });
  }
  if (ctl.running && ctl.capIndex < 2 && ctl.safetyAlerted) {
    faults.push({ id: 'static-high', message: 'Total static pressure went over the limit this call — blower stepped down' });
  }
  if (filterStatus.pct != null && filterStatus.pct >= 100) {
    faults.push({ id: 'filter-due', message: `Air filter is at ${Math.round(filterStatus.pct)}% — change it` });
  }
  return faults;
}

function updateFaultAlerts(s, now) {
  if (s.mode === 'off') { faultState.sensorAlerted = false; return; }
  const avg = averages(now);
  const bad = (!avg.ok && now - ctl.runningSince > 2 * 60 * 1000) || ctl.tubeFault;
  if (bad && !faultState.sensorAlerted) {
    faultState.sensorAlerted = true;
    sendPush(
      ctl.tubeFault
        ? 'Static pressure readings look wrong (a tube may have come off a port). The autopilot is holding Medium until they look right again.'
        : 'A static pressure sensor stopped reading. The autopilot is holding Medium until it comes back.',
      'HVAC: Pressure Sensor Problem'
    );
  } else if (!bad && avg.ok && faultState.sensorAlerted) {
    faultState.sensorAlerted = false;
    sendPush('Static pressure sensors are reading normally again.', 'HVAC: Pressure Sensors Resolved');
  }

  const age = filterAgeDays(s, now);
  if (age != null && age >= FILTER_AGE_ALERT_DAYS && !s.filter.alertedAge) {
    sendPush(`The air filter has been in for ${Math.floor(age)} days. Change it even if the gauge still looks OK.`, 'HVAC: Filter Age');
    saveSettings({ ...s, filter: { ...s.filter, alertedAge: true } }).catch(e => console.error('[StaticPressure] Save failed:', e.message));
  }
}

// ── Daily history (filter % trend, max TESP, minutes per step) ──────────────
function todayEntry() {
  const day = moment().format('YYYY-MM-DD');
  let e = history[history.length - 1];
  if (!e || e.day !== day) {
    e = { day, filterPct: filterStatus.pct != null ? round(filterStatus.pct, 1) : null, tespMaxIn: null, minutes: { Low: 0, Medium: 0, Turbo: 0 } };
    history.push(e);
    if (history.length > HISTORY_DAYS) history = history.slice(-HISTORY_DAYS);
    historyDirty = true;
  }
  return e;
}

function accountRuntime(now) {
  const dt = lastTickAt ? Math.min(now - lastTickAt, 90 * 1000) : 0;
  lastTickAt = now;
  if (ctl.running && ctl.step && dt > 0) {
    const e = todayEntry();
    e.minutes[ctl.step] = round((e.minutes[ctl.step] || 0) + dt / 60000, 1);
    historyDirty = true;
  }
  if (historyDirty && now - lastHistoryFlush >= 30 * 60 * 1000) flushHistory(now);
}

function flushHistory(now = Date.now()) {
  lastHistoryFlush = now;
  historyDirty = false;
  settingsSvc.updateSetting('staticPressureHistory', history)
    .catch(e => console.error('[StaticPressure] History save failed:', e.message));
}

function getHistory() {
  return history;
}

// ── Commands (API) ──────────────────────────────────────────────────────────
function baselineReadiness(now = Date.now()) {
  const avg = averages(now);
  if (!ctl.running) return { ok: false, reason: 'The air handler isn\'t running a call.' };
  if (ctl.step !== 'Turbo') return { ok: false, reason: 'Switch to Manual → Turbo first.' };
  if (now - ctl.stepSince < STEP_SETTLE_MS) return { ok: false, reason: `Give Turbo ${Math.ceil((STEP_SETTLE_MS - (now - ctl.stepSince)) / 1000)} s more to settle.` };
  if (!hvac.zones.length) return { ok: false, reason: 'Waiting for the thermostat loop.' };
  const notCalling = hvac.zones.filter(z => !z.calling || (z.damperPercent ?? 0) < 90);
  if (notCalling.length) return { ok: false, reason: `All four zones need to be open. Not open: ${notCalling.map(z => z.label).join(', ')}.` };
  if (!dampersQuiet(now)) return { ok: false, reason: 'Dampers are still moving.' };
  if (!avg.ok) return { ok: false, reason: 'Both sensors need a full minute of good readings.' };
  return { ok: true, reason: `Ready — will save ${avg.ductIn.toFixed(2)}".`, valueIn: avg.ductIn };
}

async function setBaseline(value) {
  const s = getSettings();
  let v;
  if (value === undefined || value === null || value === '') {
    const r = baselineReadiness();
    if (!r.ok) throw new Error(r.reason);
    v = r.valueIn;
  } else {
    v = Number(value);
    if (!Number.isFinite(v) || v < 0.05 || v > 1.5) throw new Error('Baseline must be between 0.05 and 1.5 in. w.c.');
  }
  await saveSettings({ ...s, baselineIn: round(v), baselineSetAt: Date.now() });
  ctl.upSince = null; ctl.downSince = null;
  console.log(`[StaticPressure] Baseline set to ${v.toFixed(3)}"`);
}

async function setOptions(patch) {
  const s = getSettings();
  const next = { ...s };
  if (patch.mode !== undefined) {
    if (!['off', 'manual', 'auto'].includes(patch.mode)) throw new Error("mode must be 'off', 'manual' or 'auto'");
    next.mode = patch.mode;
  }
  if (patch.manualStep !== undefined) {
    if (!STEPS.includes(patch.manualStep)) throw new Error('manualStep must be Low, Medium or Turbo');
    next.manualStep = patch.manualStep;
  }
  if (patch.ch23 !== undefined) {
    const n = Number(patch.ch23);
    if (!Number.isInteger(n) || n < -20 || n > 0) throw new Error('ch23 must be a whole number from -20 to 0');
    next.ch23 = n;
  }
  if (patch.maxTespIn !== undefined) {
    const n = Number(patch.maxTespIn);
    if (!Number.isFinite(n) || n < 0.3 || n > 1.2) throw new Error('maxTespIn must be between 0.3 and 1.2');
    next.maxTespIn = n;
  }
  if (patch.filterChangeRatio !== undefined) {
    const n = Number(patch.filterChangeRatio);
    if (!Number.isFinite(n) || n < 1.2 || n > 5) throw new Error('filterChangeRatio must be between 1.2 and 5');
    next.filter = { ...next.filter, changeRatio: n };
  }
  for (const key of ['tesp', 'filter']) {
    if (patch.invert?.[key] !== undefined) {
      next.sensors = { ...next.sensors, [key]: { ...next.sensors[key], invert: !!patch.invert[key] } };
    }
  }
  if (next.mode !== s.mode && ctl.running) {
    ctl.stepSince = Date.now(); // treat a mode switch like a step change for settling
    ctl.upSince = null; ctl.downSince = null;
  }
  await saveSettings(next);
}

async function resetFilter() {
  const s = getSettings();
  await saveSettings({
    ...s,
    filter: {
      ...s.filter,
      installedAt: Date.now(),
      newDp: { Low: null, Medium: null, Turbo: null },
      alerted80: false, alerted100: false, alertedAge: false,
    },
  });
  filterStatus = { pct: 0, step: null, at: Date.now() };
  console.log('[StaticPressure] New filter installed — relearning clean-filter readings.');
}

// ── State for the web app ───────────────────────────────────────────────────
function getState() {
  const now = Date.now();
  const s = getSettings();
  const avg = averages(now);
  const th = thresholdsFor(s);
  const cfm = stepCfm(s.ch23);
  const age = filterAgeDays(s, now);
  return {
    mode: s.mode,
    manualStep: s.manualStep,
    ch23: s.ch23,
    maxTespIn: s.maxTespIn,
    simulated: SIM,
    sensors: {
      tesp:   { ...sensorStatus.tesp,   bus: s.sensors.tesp.bus,   invert: s.sensors.tesp.invert,   lastValueIn: round(sensorStatus.tesp.lastValueIn) },
      filter: { ...sensorStatus.filter, bus: s.sensors.filter.bus, invert: s.sensors.filter.invert, lastValueIn: round(sensorStatus.filter.lastValueIn) },
    },
    readings: { tespIn: round(avg.tespIn), filterIn: round(avg.filterIn), ductIn: round(avg.ductIn), ok: avg.ok, tespOk: avg.tespOk, filterOk: avg.filterOk },
    running: ctl.running,
    heating: ctl.heating,
    step: ctl.step,
    stepSince: ctl.step ? ctl.stepSince : null,
    allowedSteps: ctl.running ? ctl.allowed : [],
    reason: ctl.reason,
    cappedBySafety: ctl.running && ctl.capIndex < 2,
    cfm,
    currentCfm: ctl.step ? cfm[ctl.step] : 0,
    baseline: { valueIn: s.baselineIn, setAt: s.baselineSetAt, readiness: baselineReadiness(now) },
    thresholds: th && {
      upFromLowIn: round(th.upFromLowIn), upFromMediumIn: round(th.upFromMediumIn),
      downAboveIn: round(th.downAboveIn), dumpTargetIn: round(th.dumpTargetIn),
    },
    filter: {
      installedAt: s.filter.installedAt,
      ageDays: age == null ? null : Math.floor(age),
      changeRatio: s.filter.changeRatio,
      newDp: s.filter.newDp,
      pct: filterStatus.pct == null ? null : round(filterStatus.pct, 1),
      pctAt: filterStatus.at || null,
      pctStep: filterStatus.step,
      stillLearning: STEPS.filter(st => s.filter.newDp[st] == null),
    },
    zonesOpen: hvac.zones.filter(z => z.calling && (z.damperPercent ?? 0) > 0).map(z => z.label),
    dampersSettled: dampersQuiet(now),
    faults: getFaults(),
  };
}

// ── Init ────────────────────────────────────────────────────────────────────
function init() {
  const s = getSettings();
  history = Array.isArray(settingsSvc.get()?.staticPressureHistory) ? settingsSvc.get().staticPressureHistory.slice(-HISTORY_DAYS) : [];
  const last = [...history].reverse().find(e => e.filterPct != null);
  if (last) filterStatus = { pct: last.filterPct, step: null, at: 0 };

  if (!SIM) {
    sensorA = new Sdp810('A (TESP)', s.sensors.tesp.bus);
    sensorB = new Sdp810('B (filter)', s.sensors.filter.bus);
  } else {
    console.log('[StaticPressure] STATIC_PRESSURE_SIM=1 — using the simulated duct model.');
  }
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => { poll().catch(e => console.error('[StaticPressure] Poll error:', e.message)); }, POLL_MS);
  console.log(`[StaticPressure] Initialized (mode: ${s.mode}).`);
}

module.exports = {
  init,
  setHvacContext,
  resolveOutputs,
  getState,
  getHistory,
  getFaults,
  setOptions,
  setBaseline,
  resetFilter,
  STEPS,
  // Test hooks — let a script feed readings and a clock without hardware.
  _test: { pushSample, ctl, crc8, thresholdsFor, stepCfm, averages, samples },
};
