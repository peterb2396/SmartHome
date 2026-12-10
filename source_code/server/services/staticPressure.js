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
 *           timer, CH8 never touched. Sensors, the filter gauge and
 *           baseline learning still run. The default, so deploying this
 *           changes nothing until the hardware is in and someone opts in.
 *   auto    The autopilot below.
 * There is deliberately no manual step picker: the baseline and the filter
 * are learned from ordinary calls, so nothing needs a forced step.
 *
 * ── Autopilot rules (cooling) ─────────────────────────────────────────────
 * Every call starts on Low. All readings are 60 s averages. Nothing is
 * decided while a damper is moving, for 60 s after one stops, or for 3 min
 * after any step change. A condition must then hold for 2 min:
 *   step up    if duct static ≤ (B + 0.05) ÷ M   (M = (next CFM ÷ this CFM)²,
 *              i.e. the predicted static on the next step stays within
 *              0.05" of the all-zones-on-Turbo baseline B)
 *   step down  if duct static > B + 0.12
 * The barometric dump is weighted to open at ≈ B + 0.15 — above both
 * thresholds, so on Medium/Turbo the autopilot backs off before the dump
 * opens; on Low there's nothing lower and the dump takes the excess.
 * Safety: TESP over maxTespIn (0.80") for 1 min → one step down, capped
 * there for the rest of the call, push alert.
 * Sensor problem → hold Medium (= the old behavior) + fault.
 *
 * ── Baseline B: learned, never entered ────────────────────────────────────
 * B = duct static with every zone open on Turbo, the least restrictive the
 * ducts ever get. Any call (off or auto mode) where every zone is calling,
 * each damper sits at its balance setting, nothing is moving and the step
 * has been steady 3 + 1 min gives one sample (one per call), on whatever
 * step it's on: duct static × (Turbo CFM ÷ this step's CFM)² — the same
 * airflow² rule the step-up check relies on. So it never needs a forced
 * step, and it keeps learning even if the ducts get tighter than B says.
 *   first sample             → B
 *   within 30 % of B         → B moves 25 % of the way toward it (follows
 *                              small shifts, e.g. heating vs cooling)
 *   further than 30 % away   → ignored, unless 3 in a row agree with each
 *                              other: then B jumps there (registers or
 *                              damper balance changed) + push
 * Until B exists, auto holds Medium (the old behavior); the first call with
 * every zone open teaches it, and the rules take over from there.
 *
 * ── Filter gauge: learns itself, notices a new filter ─────────────────────
 * Filter drop depends on airflow, so everything is per step. "New" for a
 * step = its first steady (4 min, dampers quiet) reading after a filter
 * change, refined downward for 3 days. % = how far the drop has climbed
 * from new toward changeRatio × new. A new filter is DETECTED: a steady
 * reading ≥ 20 % and ≥ 0.02" below the previous call's reading on the same
 * step, holding 2 min → gauge resets to 0 %, relearns, push. A tube coming
 * off can't look like that (F off reads higher, R off reads negative). A
 * filter swapped while still under about a third used is too small a drop
 * to tell from normal variation; POST /new-filter (gear menu) covers it.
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
const FILTER_LEARN_MS = 4 * 60 * 1000;
const FILTER_READ_MS = 3 * 60 * 1000;
const TUBE_CHECK_AFTER_MS = 2 * 60 * 1000;

const UP_MARGIN_IN = 0.05;
const DOWN_MARGIN_IN = 0.12;
const DUMP_MARGIN_IN = 0.15;
const FILTER_AGE_ALERT_DAYS = 90;
const FILTER_DROP_RATIO = 0.8;     // a new filter reads ≤ 80 % of the last call's drop…
const FILTER_DROP_MIN_IN = 0.02;   // …and at least this much lower
const FILTER_REFINE_DAYS = 3;      // "new" numbers can still come down this long after a change

const BASELINE_HOLD_MS = 60 * 1000;   // after a step's 3-min settle, every zone open this long → sample
const BASELINE_MIN_IN = 0.10;      // plausible range for B (all zones open, scaled to Turbo)
const BASELINE_MAX_IN = 1.0;
const BASELINE_FOLLOW = 0.25;      // how far each agreeing sample moves B
const BASELINE_JUMP = 0.30;        // samples further than this (fraction of B) are held back…
const BASELINE_CONFIRM = 3;        // …until this many in a row agree with each other
const HISTORY_DAYS = 400;

const STEPS = ['Low', 'Medium', 'Turbo'];

const DEFAULTS = {
  mode: 'off',              // 'off' | 'auto'
  ch23: -10,
  maxTespIn: 0.80,
  baselineIn: null,         // learned — see "Baseline B" above
  baselineSetAt: null,      // first learned
  baselineUpdatedAt: null,  // last sample that moved it
  baselineSamples: 0,
  baselinePending: null,    // { valueIn, count } — far-off samples waiting to be confirmed
  filter: {
    installedAt: null,      // when the current filter was detected (or first seen)
    changeRatio: 2,         // "change when the drop doubles" — adjustable
    newDp: { Low: null, Medium: null, Turbo: null },
    lastDp: { Low: null, Medium: null, Turbo: null }, // { dp, at } — last steady reading per step from a previous call
    lastChange: null,       // { at, step, fromIn, toIn } or { at, manual: true }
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
// Newest settings handed to Mongo but not yet written back into the
// settings cache — read-your-writes, so two saves in one tick can't undo
// each other. Saves run one at a time in order.
let unsaved = null;
let saveChain = Promise.resolve();

function getSettings() {
  const stored = unsaved || settingsSvc.get()?.staticPressure || {};
  const rest = { ...stored };
  delete rest.manualStep; // retired with the manual mode
  return {
    ...DEFAULTS,
    ...rest,
    mode: stored.mode === 'auto' ? 'auto' : 'off', // a stored 'manual' (retired) falls back to off
    filter: {
      ...DEFAULTS.filter,
      ...(stored.filter || {}),
      newDp: { ...DEFAULTS.filter.newDp, ...(stored.filter?.newDp || {}) },
      lastDp: { ...DEFAULTS.filter.lastDp, ...(stored.filter?.lastDp || {}) },
    },
    sensors: {
      tesp:   { ...DEFAULTS.sensors.tesp,   ...(stored.sensors?.tesp || {}) },
      filter: { ...DEFAULTS.sensors.filter, ...(stored.sensors?.filter || {}) },
    },
  };
}

function saveSettings(next) {
  unsaved = next;
  const write = saveChain.then(() => settingsSvc.updateSetting('staticPressure', next));
  saveChain = write.catch(() => {}).then(() => { if (unsaved === next) unsaved = null; });
  return write;
}

function saveQuietly(next) {
  saveSettings(next).catch(e => console.error('[StaticPressure] Save failed:', e.message));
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
  baselineSince: null, baselineTaken: false,
  callDp: {}, filterDropSince: null,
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

// Zones that aren't fully part of the call right now: not calling, still
// moving, or short of their own balance setting.
function zonesNotOpen() {
  return hvac.zones.filter(z =>
    !z.calling || z.damperMoving || !((z.damperPercent ?? 0) > 0) ||
    (z.damperPercent ?? 0) < (z.balancePercent ?? 100) - 2);
}

function allZonesOpen() {
  return hvac.zones.length > 0 && zonesNotOpen().length === 0;
}

// ── Autopilot ───────────────────────────────────────────────────────────────
function allowedSteps(heating, timerStage2) {
  if (!heating) return STEPS.slice();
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
  if (!ctl.step) setStep(clampStep(ctl.allowed[0], ctl.allowed, ctl.capIndex), now, 'Call started');
  const clamped = clampStep(ctl.step, ctl.allowed, ctl.capIndex);
  if (clamped !== ctl.step) setStep(clamped, now, 'Step not available right now');

  // Tube-off check: duct static far below the least it can ever be on this step.
  let tubeProblem = false;
  if (avg.ok && sinceStep >= TUBE_CHECK_AFTER_MS) {
    if (avg.filterIn < -0.02) tubeProblem = true; // R tube off makes the filter read negative
    if (avg.tespIn < 0.05) tubeProblem = true;
    if (th && avg.ductIn < 0.6 * th.minPlausibleIn[ctl.step]) tubeProblem = true; // S tube off
  }
  if (tubeProblem) { ctl.tubeSince ??= now; } else { ctl.tubeSince = null; }
  ctl.tubeFault = ctl.tubeSince != null && now - ctl.tubeSince >= HOLD_MS;

  // Safety: TESP over the limit for a minute → one step down,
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

  if (!avg.ok || ctl.tubeFault) {
    setStep(clampStep('Medium', ctl.allowed, ctl.capIndex), now,
      ctl.tubeFault ? 'Readings look like a tube is off — holding Medium' : 'No sensor readings — holding Medium');
    ctl.upSince = null; ctl.downSince = null;
    return;
  }
  if (!th) {
    setStep(clampStep('Medium', ctl.allowed, ctl.capIndex), now,
      allZonesOpen() ? 'Learning the baseline — every zone open, measuring' : 'Learning the baseline — Medium until a call with every zone open');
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
    if (ctl.running) {
      console.log('[StaticPressure] Call ended.');
      commitCallReadings();
    }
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
      baselineSince: null, baselineTaken: false, callDp: {}, filterDropSince: null,
    });
  }
  ctl.heating = !!heating;

  if (s.mode === 'off') {
    ctl.allowed = ['Medium', 'Turbo'];
    setStep(timerStage2 ? 'Turbo' : 'Medium', now, 'Autopilot off — 20-minute stage-2 timer');
  } else {
    ctl.allowed = allowedSteps(ctl.heating, timerStage2);
    decide(s, now);
  }

  updateBaseline(now);
  updateFilter(now);
  updateFaultAlerts(getSettings(), now);
  return { y2: ctl.step === 'Turbo', dhCut: ctl.step === 'Low' };
}

// ── Filter gauge ────────────────────────────────────────────────────────────
function filterPctFor(s, step, dpIn) {
  const n = s.filter.newDp?.[step];
  if (!(n > 0) || !(s.filter.changeRatio > 1)) return null;
  return Math.max(0, ((dpIn - n) / (n * (s.filter.changeRatio - 1))) * 100);
}

function updateFilter(now) {
  if (!ctl.running || !ctl.step) return;
  const avg = averages(now);
  if (!avg.filterOk || ctl.tubeFault || !dampersQuiet(now)) { ctl.filterDropSince = null; return; }
  const steady = now - ctl.stepSince;
  if (steady < FILTER_READ_MS || !(avg.filterIn > 0.01)) return;

  const s = getSettings();
  const f = s.filter;
  const step = ctl.step;
  const dp = avg.filterIn;

  // 1) A new filter: clearly below the previous call's reading on this
  //    same step, and still holding two minutes later.
  const ref = f.lastDp[step];
  const oldNew = f.newDp[step];
  const dropped = ref && ref.dp - dp >= FILTER_DROP_MIN_IN && dp <= FILTER_DROP_RATIO * ref.dp &&
    !(oldNew > 0 && dp < 0.4 * oldNew); // far below even the last clean filter → suspect the sensor, not a swap
  if (dropped) {
    ctl.filterDropSince ??= now;
    if (now - ctl.filterDropSince >= HOLD_MS) filterChanged(s, step, ref.dp, dp, now);
    else ctl.filterNote = `Filter drop fell from ${ref.dp.toFixed(2)}" — checking for a new filter`;
    return;
  }
  ctl.filterDropSince = null;
  ctl.filterNote = null;
  // Only unsuspicious readings become the next call's reference, so a drop
  // that a short call couldn't confirm still gets caught next time.
  ctl.callDp[step] = { dp: round(dp), at: now };

  // 2) Learn this step's clean-filter number (first steady reading), and
  //    let it come down for a few days after a change.
  const refining = oldNew > 0 && f.installedAt && now - f.installedAt < FILTER_REFINE_DAYS * 86400000 && dp < oldNew - 0.002;
  if ((!(oldNew > 0) || refining) && steady >= FILTER_LEARN_MS) {
    saveQuietly({
      ...s,
      filter: { ...f, installedAt: f.installedAt || now, newDp: { ...f.newDp, [step]: round(dp) } },
    });
    if (!(oldNew > 0)) console.log(`[StaticPressure] Learned new-filter drop on ${step}: ${dp.toFixed(3)}"`);
    return;
  }

  // 3) The gauge.
  const pct = filterPctFor(s, step, dp);
  if (pct == null) return;
  filterStatus = { pct, step, at: now };
  const day = todayEntry();
  day.filterPct = round(pct, 1);
  historyDirty = true;

  const flags = {};
  if (pct >= 100 && !f.alerted100) {
    flags.alerted100 = true; flags.alerted80 = true;
    sendPush(`The air filter is at ${Math.round(pct)}% — time to change it. The gauge resets on its own when it sees the new one.`, 'HVAC: Change Filter');
  } else if (pct >= 80 && !f.alerted80) {
    flags.alerted80 = true;
    sendPush(`The air filter is at ${Math.round(pct)}%. Good time to order a replacement.`, 'HVAC: Filter Getting Dirty');
  }
  if (Object.keys(flags).length) saveQuietly({ ...s, filter: { ...f, ...flags } });
}

const NO_STEPS = () => ({ Low: null, Medium: null, Turbo: null });

function filterChanged(s, step, fromIn, toIn, now) {
  const reading = { dp: round(toIn), at: now };
  saveQuietly({
    ...s,
    filter: {
      ...s.filter,
      installedAt: now,
      newDp: { ...NO_STEPS(), [step]: round(toIn) },
      lastDp: { ...NO_STEPS(), [step]: reading }, // old-filter readings must not trigger again
      lastChange: { at: now, step, fromIn: round(fromIn), toIn: round(toIn) },
      alerted80: false, alerted100: false, alertedAge: false,
    },
  });
  ctl.callDp = { [step]: reading };
  ctl.filterDropSince = null;
  ctl.filterNote = null;
  filterStatus = { pct: 0, step, at: now };
  const day = todayEntry();
  day.filterPct = 0;
  day.filterChanged = true;
  historyDirty = true;
  console.log(`[StaticPressure] New filter detected on ${step}: ${fromIn.toFixed(3)}" → ${toIn.toFixed(3)}"`);
  sendPush(
    `New filter detected — the pressure drop across it fell from ${fromIn.toFixed(2)}" to ${toIn.toFixed(2)}" on ${step}. ` +
    'The filter gauge is back to 0%.',
    'HVAC: New Filter Detected'
  );
}

// End of a call: this call's steady readings become the reference the
// next call compares against.
function commitCallReadings() {
  if (!Object.keys(ctl.callDp).length) return;
  const s = getSettings();
  saveQuietly({ ...s, filter: { ...s.filter, lastDp: { ...s.filter.lastDp, ...ctl.callDp } } });
  ctl.callDp = {};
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
  if (!ctl.running || !ctl.step) return { ok: false, reason: 'Learns during the next call with every zone open.' };
  if (!hvac.zones.length) return { ok: false, reason: 'Waiting for the thermostat loop.' };
  const notOpen = zonesNotOpen();
  if (notOpen.length) return { ok: false, reason: `Learns during a call with every zone open (not open now: ${notOpen.map(z => z.label).join(', ')}).` };
  if (now - ctl.stepSince < STEP_SETTLE_MS) return { ok: false, reason: `Every zone open — letting ${ctl.step} settle.` };
  if (!dampersQuiet(now)) return { ok: false, reason: 'Every zone open — dampers still moving.' };
  if (!avg.ok || ctl.tubeFault) return { ok: false, reason: 'Every zone open — waiting for good readings from both sensors.' };
  const cfm = stepCfm(getSettings().ch23);
  const valueIn = avg.ductIn * (cfm.Turbo / cfm[ctl.step]) ** 2;
  return { ok: true, reason: `Every zone open — measuring (${valueIn.toFixed(2)}" scaled to Turbo).`, valueIn };
}

// Pure: where B goes given one new sample v. Returns the settings patch and
// what happened ('first' | 'follow' | 'held' | 'moved' | 'rejected').
function nextBaseline(s, v, now) {
  const B = s.baselineIn;
  if (!(v >= BASELINE_MIN_IN && v <= BASELINE_MAX_IN)) return { event: 'rejected', patch: {} };
  if (typeof B !== 'number') {
    return { event: 'first', patch: { baselineIn: round(v), baselineSetAt: now, baselineUpdatedAt: now, baselineSamples: 1, baselinePending: null } };
  }
  if (Math.abs(v - B) <= BASELINE_JUMP * B) {
    return { event: 'follow', patch: { baselineIn: round(B + BASELINE_FOLLOW * (v - B)), baselineUpdatedAt: now, baselineSamples: (s.baselineSamples || 1) + 1, baselinePending: null } };
  }
  const p = s.baselinePending;
  const pending = p && Math.abs(v - p.valueIn) <= 0.15 * p.valueIn
    ? { valueIn: round((p.valueIn * p.count + v) / (p.count + 1)), count: p.count + 1 }
    : { valueIn: round(v), count: 1 };
  if (pending.count >= BASELINE_CONFIRM) {
    return { event: 'moved', patch: { baselineIn: pending.valueIn, baselineUpdatedAt: now, baselineSamples: 1, baselinePending: null } };
  }
  return { event: 'held', patch: { baselinePending: pending } };
}

function updateBaseline(now) {
  const r = baselineReadiness(now);
  if (!r.ok) { ctl.baselineSince = null; return; }
  ctl.baselineSince ??= now;
  if (ctl.baselineTaken || now - ctl.baselineSince < BASELINE_HOLD_MS) return;
  ctl.baselineTaken = true; // one sample per call

  const s = getSettings();
  const was = s.baselineIn;
  const { event, patch } = nextBaseline(s, r.valueIn, now);
  console.log(`[StaticPressure] Baseline sample ${r.valueIn.toFixed(3)}" → ${event}${patch.baselineIn != null ? ` (B = ${patch.baselineIn.toFixed(3)}")` : ''}`);
  if (!Object.keys(patch).length) return;
  saveQuietly({ ...s, ...patch });
  if (event === 'moved') { ctl.upSince = null; ctl.downSince = null; } // thresholds jumped — re-time
  if (event === 'first') {
    sendPush(
      `Learned your duct baseline: ${patch.baselineIn.toFixed(2)}" (every zone open, scaled to Turbo).` +
      (s.mode === 'auto' ? ' The autopilot now picks Low, Medium or Turbo from live pressure.' : ''),
      'HVAC: Pressure Baseline Learned'
    );
  } else if (event === 'moved') {
    sendPush(
      `Your duct baseline moved from ${was.toFixed(2)}" to ${patch.baselineIn.toFixed(2)}" over the last ${BASELINE_CONFIRM} all-zone calls. ` +
      'If you changed registers or damper balance, that explains it.',
      'HVAC: Pressure Baseline Changed'
    );
  }
}

// By hand from the API: a number sets B, null clears it so it relearns.
async function setBaseline(value) {
  const s = getSettings();
  if (value === undefined || value === null || value === '') {
    await saveSettings({ ...s, baselineIn: null, baselineSetAt: null, baselineUpdatedAt: null, baselineSamples: 0, baselinePending: null });
    console.log('[StaticPressure] Baseline cleared — will relearn.');
    return;
  }
  const v = Number(value);
  if (!Number.isFinite(v) || v < 0.05 || v > 1.5) throw new Error('Baseline must be between 0.05 and 1.5 in. w.c.');
  const now = Date.now();
  await saveSettings({ ...s, baselineIn: round(v), baselineSetAt: s.baselineSetAt || now, baselineUpdatedAt: now, baselineSamples: 1, baselinePending: null });
  ctl.upSince = null; ctl.downSince = null;
  console.log(`[StaticPressure] Baseline set by hand to ${v.toFixed(3)}"`);
}

async function setOptions(patch) {
  const s = getSettings();
  const next = { ...s };
  if (patch.mode !== undefined) {
    if (!['off', 'auto'].includes(patch.mode)) throw new Error("mode must be 'off' or 'auto'");
    next.mode = patch.mode;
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

// Fallback for a swap the pressure can't show (filter changed while still
// nearly clean, or a different filter type) — normally detected by itself.
async function resetFilter() {
  const s = getSettings();
  const now = Date.now();
  await saveSettings({
    ...s,
    filter: {
      ...s.filter,
      installedAt: now,
      newDp: NO_STEPS(),
      lastDp: NO_STEPS(),
      lastChange: { at: now, manual: true },
      alerted80: false, alerted100: false, alertedAge: false,
    },
  });
  ctl.callDp = {};
  ctl.filterDropSince = null;
  filterStatus = { pct: 0, step: null, at: now };
  console.log('[StaticPressure] Filter gauge reset by hand — relearning clean-filter readings.');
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
    baseline: {
      valueIn: s.baselineIn,
      learned: typeof s.baselineIn === 'number',
      setAt: s.baselineSetAt,
      updatedAt: s.baselineUpdatedAt,
      samples: s.baselineSamples,
      pending: s.baselinePending,
      status: baselineReadiness(now).reason,
    },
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
      lastChange: s.filter.lastChange,
      note: ctl.filterNote || null,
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
  _test: { pushSample, ctl, crc8, thresholdsFor, stepCfm, averages, samples, nextBaseline, getSettings },
};
