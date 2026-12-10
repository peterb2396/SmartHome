/**
 * Damper positions — remembered, not re-homed
 * ─────────────────────────────────────────────────────────────────
 * The zone dampers are EcoJay APDM-B60 actuators: 3-wire floating control
 * (24V on OPEN drives open, 24V on CLOSE drives closed, neither = hold where
 * it is), 60 s for a full 90° stroke, 5 Nm, no position feedback. So the
 * only way to know where one is, is to keep track of every move.
 *
 * This used to be solved by "homing" every damper on every server start: a
 * full-length CLOSE pulse on all four at once. That threw away a perfectly
 * good position after a routine restart, slammed every zone shut for a
 * minute (with whatever air the blower was still moving), and ran each motor
 * into its end stop for up to 61 s even when it was already closed.
 *
 * Instead:
 *   • Every move is written to a small state file BEFORE its relay is
 *     energized, and again when it ends. On a planned stop (pm2's SIGINT,
 *     SIGTERM) an in-flight move's real progress is worked out from elapsed
 *     time and saved, then its relay is released. A crash skips that — the
 *     board-readback below covers it.
 *   • On start, the damper relay board is READ before anything writes to it
 *     (i2cRelay.readBoard). If the board kept its state (Node restarted, the
 *     Pi didn't lose power), any relay still on tells us the move kept
 *     going while Node was down — the damper ran for (now − move start),
 *     which almost always means it reached its end stop: an exact position.
 *     If the board lost power (power-on default registers, or the optional
 *     early-boot script's marker — see scripts/relays-safe-boot.sh), every
 *     pin floated high, OPEN and CLOSE together, so those are unknown.
 *   • Only a damper whose position is genuinely unknown gets a sync stroke
 *     (full travel + 10 %), and only that one, the next time it's driven —
 *     toward whichever end its target is nearer.
 *   • Any move that ends at 0 % or 100 % runs a few seconds past the end
 *     stop, so ordinary call-end closes keep re-zeroing timing drift for
 *     free. A few seconds of stall at an end stop is what these actuators
 *     are built for (Belimo-style electronic overload protection); a full
 *     minute of it on every restart wasn't necessary.
 *
 * The state file lives outside the repo (default ~/.smarthome/), because the
 * server runs under nodemon, which restarts on .json changes in its folder.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const i2cRelay = require('./i2cRelay');

const STATE_FILE = process.env.DAMPER_STATE_FILE || path.join(os.homedir(), '.smarthome', 'damper-positions.state');
const BOOT_MARKER = process.env.RELAY_BOOT_MARKER || '/run/smarthome-relays-reset';
const END_OVERDRIVE_PCT = 8;   // run this much past 0 %/100 % to re-zero against the end stop (≈5 s)
const SYNC_STROKE_PCT = 110;   // unknown position: full stroke + margin (≈67 s)
const MIN_MOVE_PCT = 3;        // smaller corrections aren't worth pulsing a relay for

let board = null;
let zoneList = [];
const st = {};                 // zoneId -> { position: 0-100 | null, moving: Move | null }
let lastActivity = 0;
let writeErrorLogged = false;
let clock = { now: () => Date.now(), later: (fn, ms) => setTimeout(fn, ms) };

// Move = { dir: 'opening'|'closing', from: number|null, to: number,
//          startedAt, durationMs, sync: bool }

function travelMs(zone) { return zone.fullTravelSeconds * 1000; }
function clamp(v) { return Math.max(0, Math.min(100, v)); }
function round1(v) { return Math.round(v * 10) / 10; }

// ── Persistence ─────────────────────────────────────────────────────────────
function save(clean = false) {
  const data = {
    version: 1,
    savedAt: clock.now(),
    clean,
    zones: Object.fromEntries(zoneList.map(z => [z.id, { position: st[z.id].position, moving: st[z.id].moving }])),
  };
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const tmp = `${STATE_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, STATE_FILE);
    writeErrorLogged = false;
  } catch (e) {
    if (!writeErrorLogged) console.error(`[Dampers] Couldn't save positions to ${STATE_FILE}:`, e.message);
    writeErrorLogged = true;
  }
}

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return data && data.version === 1 ? data : null;
  } catch {
    return null;
  }
}

// The early-boot script leaves "<epoch> 0x20 0x21 …" in /run (cleared every
// boot) listing the boards it found in their power-on state.
function markerSaysPowerLost(address, savedAt) {
  try {
    const text = fs.readFileSync(BOOT_MARKER, 'utf8').trim();
    const [epoch, ...boards] = text.split(/\s+/);
    const at = Number(epoch) * 1000;
    return boards.includes(`0x${address.toString(16)}`) && (!savedAt || at > savedAt);
  } catch {
    return false;
  }
}

// ── Boot: work out where each damper actually is ────────────────────────────
function reconcile(zone, rec, read, powerLost, now) {
  if (powerLost) return { position: null, how: 'relay board lost power — position unknown' };
  if (!rec) return { position: null, how: 'no saved position yet' };

  const openOn = read ? read.channels[zone.openCh] : false;
  const closeOn = read ? read.channels[zone.closeCh] : false;
  const m = rec.moving;

  if (openOn && closeOn) return { position: null, how: 'both relays were on' };
  if (openOn || closeOn) {
    const dir = openOn ? 'opening' : 'closing';
    const end = dir === 'opening' ? 100 : 0;
    if (!m || m.dir !== dir) return { position: null, how: `${dir} relay was on with no saved move` };
    const ranPct = ((now - m.startedAt) / travelMs(zone)) * 100;
    if (m.from == null) {
      return ranPct >= 100 ? { position: end, how: `kept ${dir} while Node was down — at its end stop` }
        : { position: null, how: 'sync stroke was cut short' };
    }
    const pos = dir === 'opening' ? m.from + ranPct : m.from - ranPct;
    if (pos >= 100 || pos <= 0) return { position: clamp(pos), how: `kept ${dir} while Node was down — at its end stop` };
    return { position: round1(pos), how: `kept ${dir} while Node was down — stopped at ${round1(pos)} %` };
  }

  if (m) {
    // Relay off but a move was still recorded: its timer turned the relay off
    // and Node died before writing the result. Only trustworthy if we could
    // actually read the board.
    return read ? { position: m.to, how: 'move had finished' } : { position: null, how: 'move in progress at last stop' };
  }
  return { position: typeof rec.position === 'number' ? rec.position : null, how: rec.clean ? 'saved at shutdown' : 'last saved position' };
}

function init(zones, address) {
  zoneList = zones;
  board = address;
  const now = clock.now();
  const saved = load();
  const read = i2cRelay.readBoard(address); // must come before any write to this board
  const powerLost = (read && !read.configured) || markerSaysPowerLost(address, saved?.savedAt);

  const summary = [];
  for (const zone of zones) {
    const rec = saved?.zones?.[zone.id];
    const r = reconcile(zone, rec, read, powerLost, now);
    st[zone.id] = { position: r.position, moving: null };
    summary.push({ zone: zone.id, position: r.position, how: r.how });
    console.log(`[Dampers] ${zone.label}: ${r.position == null ? 'position unknown — will sync on its next move' : `${r.position} %`} (${r.how})`);
  }
  // Stop anything that was still driving, and take ownership of the board.
  for (const zone of zones) {
    i2cRelay.setChannel(address, zone.openCh, false);
    i2cRelay.setChannel(address, zone.closeCh, false);
  }
  save();
  return summary;
}

// ── Moves ───────────────────────────────────────────────────────────────────
// Live estimate, including partway through a move. null = unknown.
function position(zoneId) {
  const s = st[zoneId];
  if (!s) return null;
  const m = s.moving;
  if (!m) return s.position;
  if (m.from == null) return null;
  const zone = zoneList.find(z => z.id === zoneId);
  const ranPct = (Math.min(clock.now() - m.startedAt, m.durationMs) / travelMs(zone)) * 100;
  return round1(clamp(m.dir === 'opening' ? m.from + ranPct : m.from - ranPct));
}

function moving(zoneId) { return st[zoneId]?.moving?.dir || null; }
function movingTo(zoneId) { return st[zoneId]?.moving ? st[zoneId].moving.to : null; }
function anyMoving() { return zoneList.some(z => st[z.id].moving); }
function lastActivityMs() { return lastActivity; }

// Starts a move toward targetPercent if one is needed. Returns true if it did.
// Never interrupts a move in flight (no feedback to reverse from) — the next
// call after it finishes re-evaluates.
function drive(zone, targetPercent) {
  const s = st[zone.id];
  if (!s || s.moving) return false;
  const target = clamp(Math.round(targetPercent));
  const now = clock.now();

  let move;
  if (s.position == null) {
    const end = target > 50 ? 100 : 0;
    move = {
      dir: end === 100 ? 'opening' : 'closing', from: null, to: end, sync: true,
      durationMs: Math.round((SYNC_STROKE_PCT / 100) * travelMs(zone)),
    };
  } else {
    const delta = target - s.position;
    if (Math.abs(delta) < MIN_MOVE_PCT) return false;
    const atEnd = target === 0 || target === 100;
    const pct = Math.abs(delta) + (atEnd ? END_OVERDRIVE_PCT : 0);
    move = {
      dir: delta > 0 ? 'opening' : 'closing', from: s.position, to: target, sync: false,
      durationMs: Math.round((pct / 100) * travelMs(zone)),
    };
  }
  move.startedAt = now;

  const ch = move.dir === 'opening' ? zone.openCh : zone.closeCh;
  const other = move.dir === 'opening' ? zone.closeCh : zone.openCh;
  s.moving = move;
  save(); // on disk BEFORE the relay goes on — see reconcile()
  i2cRelay.setChannel(board, other, false); // never both at once
  i2cRelay.setChannel(board, ch, true);
  lastActivity = now;
  console.log(`[Dampers] ${zone.label} ${move.dir} ${move.from == null ? '(sync stroke)' : `${move.from} %`} -> ${move.to} % (${(move.durationMs / 1000).toFixed(1)} s)`);

  clock.later(() => {
    if (s.moving !== move) return; // superseded by shutdown()
    i2cRelay.setChannel(board, ch, false);
    s.position = move.to;
    s.moving = null;
    lastActivity = clock.now();
    save();
    console.log(`[Dampers] ${zone.label} now ${move.to} %`);
  }, move.durationMs);
  return true;
}

// Planned stop: release every damper relay and save where each one got to.
function shutdown() {
  const now = clock.now();
  for (const zone of zoneList) {
    const s = st[zone.id];
    const m = s.moving;
    if (!m) continue;
    i2cRelay.setChannel(board, zone.openCh, false);
    i2cRelay.setChannel(board, zone.closeCh, false);
    const ranMs = now - m.startedAt;
    if (ranMs >= m.durationMs) s.position = m.to;
    else if (m.from == null) s.position = null;
    else s.position = round1(clamp(m.dir === 'opening' ? m.from + (ranMs / travelMs(zone)) * 100 : m.from - (ranMs / travelMs(zone)) * 100));
    s.moving = null;
  }
  save(true);
}

module.exports = {
  init, drive, shutdown, position, moving, movingTo, anyMoving, lastActivityMs,
  STATE_FILE,
  _test: { setClock(c) { clock = c; }, st, reconcile, END_OVERDRIVE_PCT, SYNC_STROKE_PCT },
};
