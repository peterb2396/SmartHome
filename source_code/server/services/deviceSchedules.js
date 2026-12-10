/**
 * Device Schedules
 * ─────────────────────────────────────────────────────────────────
 * Turns SmartThings devices — smart plugs, lights (dimmable or not), fans —
 * on or off at set times. Runs here on the Pi, so a schedule works with no
 * browser open. Each device has a list of rules — "turn on|off at
 * HH:mm|sunrise|sunset on these weekdays", and for a dimmer's "on" an
 * optional brightness. Rules are events, not windows: between them a device
 * stays however it was last left, so switching it by hand on the Lights
 * page is never fought.
 *
 * ── Firing ─────────────────────────────────────────────────────────
 * A rule fires once per day, on the first tick at or after its time. If
 * that fails (SmartThings unreachable, device offline) or the server was
 * down, it's retried every tick for up to CATCH_UP_MS after its time, then
 * dropped — nothing flips hours late. The last day each rule fired is
 * persisted, so a restart never re-runs one that already did. Saving a new
 * or changed rule marks its already-passed occurrences as done, so it
 * starts from its next one instead of firing the moment it's saved.
 *
 * Sunrise/sunset come from astro.sunTimes(), computed locally for the
 * house's location.
 *
 * Storage: settings keys — still named for plugs, which is all this
 * scheduled when they were created; renaming them would mean migrating
 * live schedules for no gain.
 *   'plugSchedules'    — { [deviceId]: { label, rules: [{ id, action: 'on'|'off', at: 'HH:mm'|'sunrise'|'sunset', days: [0-6, Sunday = 0], level?: 1-100 }] } }
 *   'plugScheduleRuns' — { [ruleId]: 'YYYY-MM-DD' } the latest day that rule has been handled for
 */

const crypto = require('crypto');
const moment = require('moment');
const { Mutex } = require('async-mutex');
const settingsSvc = require('./settings');
const smartthings = require('./smartthings');
const astro = require('./astro');

const TICK_MS = 20 * 1000;
const CATCH_UP_MS = 15 * 60 * 1000;
const MAX_RULES = 20;
const MAX_LABEL_LEN = 80;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const SUN_EVENTS = ['sunrise', 'sunset'];

// ruleId -> { date, at, message } — the latest failed occurrence (`at` is
// when it was due), cleared when that rule next succeeds. Memory only:
// it's for the Lights page to show, not for deciding anything.
const failures = {};
let ticking = false;

function getSchedules() {
  return settingsSvc.get()?.plugSchedules || {};
}

function getRuns() {
  return settingsSvc.get()?.plugScheduleRuns || {};
}

// Every write is read-modify-write on the same two blobs — serialized so a
// rule firing while its device's schedule is being saved can't undo either.
const writeMutex = new Mutex();

function dateKey(day) {
  return day.format('YYYY-MM-DD');
}

// When `rule` fires on the local calendar day `day` (a moment at its
// start), or null if the rule doesn't run on that weekday.
function fireTimeOn(rule, day) {
  if (!rule.days.includes(day.day())) return null;
  if (SUN_EVENTS.includes(rule.at)) return astro.sunTimes(day)[rule.at];
  const [hh, mm] = rule.at.split(':').map(Number);
  return moment(day).hours(hh).minutes(mm).seconds(0).milliseconds(0);
}

// The most recent day (today or yesterday) whose occurrence of `rule` is
// at or before `now`, as a dateKey — or null if neither is.
function lastOccurrenceKey(rule, now) {
  for (const offset of [0, 1]) {
    const day = moment(now).subtract(offset, 'days').startOf('day');
    const fire = fireTimeOn(rule, day);
    if (fire && !fire.isAfter(now)) return dateKey(day);
  }
  return null;
}

function describe(rule) {
  const when = SUN_EVENTS.includes(rule.at) ? `at ${rule.at}` : `at ${moment(rule.at, 'HH:mm').format('h:mm A')}`;
  return rule.level ? `${rule.level}%, ${when}` : when;
}

function sameRule(a, b) {
  return a.action === b.action && a.at === b.at && a.level === b.level && a.days.join() === b.days.join();
}

// Same commands the Lights page sends (see lights.js) — a level only for a
// dimmer, which is the only kind of device the page offers one for.
function commandsFor(rule) {
  const commands = [{ capability: 'switch', command: rule.action }];
  if (rule.level) commands.push({ capability: 'switchLevel', command: 'setLevel', arguments: [rule.level] });
  return commands;
}

function normalizeRules(input, existing) {
  if (!Array.isArray(input)) throw new Error('rules must be an array');
  if (input.length > MAX_RULES) throw new Error(`A device can have at most ${MAX_RULES} schedule rules`);
  const existingIds = new Set(existing.map(r => r.id));
  return input.map(r => {
    if (r?.action !== 'on' && r?.action !== 'off') throw new Error('Each rule must turn the device on or off');
    if (!SUN_EVENTS.includes(r.at) && !TIME_RE.test(r.at)) throw new Error(`"${r.at}" isn't a time (HH:mm), sunrise or sunset`);
    if (!Array.isArray(r.days) || !r.days.length || !r.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) {
      throw new Error('Each rule needs at least one day');
    }
    const hasLevel = r.action === 'on' && r.level != null;
    if (hasLevel && !(Number.isInteger(r.level) && r.level >= 1 && r.level <= 100)) {
      throw new Error('Brightness must be a whole number from 1 to 100');
    }
    return {
      id: existingIds.has(r.id) ? r.id : crypto.randomUUID(),
      action: r.action,
      at: r.at,
      days: [...new Set(r.days)].sort((a, b) => a - b),
      ...(hasLevel && { level: r.level }),
    };
  });
}

// Replaces one device's rules. An empty list removes its schedule.
async function setSchedule(deviceId, label, rules) {
  if (typeof deviceId !== 'string' || !deviceId) throw new Error('deviceId is required');
  await writeMutex.runExclusive(async () => {
    const schedules = { ...getSchedules() };
    const runs = { ...getRuns() };
    const old = schedules[deviceId]?.rules || [];
    const next = normalizeRules(rules, old);
    const now = moment();

    for (const r of old) {
      if (!next.some(n => n.id === r.id)) { delete runs[r.id]; delete failures[r.id]; }
    }
    for (const r of next) {
      const before = old.find(o => o.id === r.id);
      if (before && sameRule(before, r)) continue;
      const handled = lastOccurrenceKey(r, now);
      if (handled) runs[r.id] = handled;
      else delete runs[r.id];
      delete failures[r.id];
    }

    if (next.length) {
      schedules[deviceId] = { label: String(label || deviceId).slice(0, MAX_LABEL_LEN), rules: next };
    } else {
      delete schedules[deviceId];
    }
    await settingsSvc.updateSettings({ plugSchedules: schedules, plugScheduleRuns: runs });
  });
}

async function markRun(deviceId, ruleId, key) {
  await writeMutex.runExclusive(async () => {
    // Skip a rule deleted while its command was in flight — nothing left to mark.
    if (!getSchedules()[deviceId]?.rules.some(r => r.id === ruleId)) return;
    await settingsSvc.updateSetting('plugScheduleRuns', { ...getRuns(), [ruleId]: key });
  });
}

async function run({ deviceId, label, rule, key, fire }) {
  try {
    await smartthings.sendCommands(deviceId, commandsFor(rule));
  } catch (err) {
    const firstFailure = failures[rule.id]?.date !== key;
    failures[rule.id] = { date: key, at: fire.toISOString(), message: err.message };
    if (firstFailure) {
      console.warn(`[Schedule] Couldn't turn ${label} ${rule.action} (${describe(rule)}): ${err.message} — retrying for up to ${CATCH_UP_MS / 60000} min.`);
    }
    return;
  }
  delete failures[rule.id];
  await markRun(deviceId, rule.id, key);
  console.log(`[Schedule] Turned ${label} ${rule.action} (${describe(rule)}).`);
}

async function tick() {
  if (ticking) return; // a slow SmartThings call can outlast TICK_MS
  ticking = true;
  try {
    const now = moment();
    const runs = getRuns();
    const due = [];
    for (const [deviceId, device] of Object.entries(getSchedules())) {
      for (const rule of device.rules) {
        // Yesterday too — a rule just before midnight can still be catching up after it.
        for (const offset of [1, 0]) {
          const day = moment(now).subtract(offset, 'days').startOf('day');
          const key = dateKey(day);
          const fire = fireTimeOn(rule, day);
          if (!fire || fire.isAfter(now) || now.diff(fire) > CATCH_UP_MS) continue;
          if (runs[rule.id] >= key) continue;
          due.push({ deviceId, label: device.label, rule, key, fire });
        }
      }
    }
    // Oldest first, so when two rules for one device are both due the later one wins.
    due.sort((a, b) => a.fire - b.fire);
    for (const job of due) await run(job);
  } catch (err) {
    console.error('[Schedule] Tick failed:', err.message);
  } finally {
    ticking = false;
  }
}

// The soonest upcoming fire across a device's rules, up to a week ahead.
function nextEvent(rules, now) {
  for (let offset = 0; offset <= 7; offset++) {
    const day = moment(now).add(offset, 'days').startOf('day');
    let best = null;
    for (const rule of rules) {
      const fire = fireTimeOn(rule, day);
      if (fire && fire.isAfter(now) && (!best || fire.isBefore(best.fire))) best = { fire, rule };
    }
    // Every fire on `day` is earlier than any on a later day.
    if (best) {
      const { rule } = best;
      return { at: best.fire.toISOString(), action: rule.action, sun: SUN_EVENTS.includes(rule.at) ? rule.at : null, level: rule.level ?? null };
    }
  }
  return null;
}

function lastFailure(rules) {
  let latest = null;
  for (const rule of rules) {
    const f = failures[rule.id];
    if (f && (!latest || f.at > latest.at)) latest = { at: f.at, action: rule.action, message: f.message };
  }
  return latest;
}

function getState() {
  const now = moment();
  const { sunrise, sunset } = astro.sunTimes(now);
  const devices = {};
  for (const [deviceId, device] of Object.entries(getSchedules())) {
    devices[deviceId] = {
      label: device.label,
      rules: device.rules,
      next: nextEvent(device.rules, now),
      lastFailure: lastFailure(device.rules),
    };
  }
  return {
    devices,
    sunrise: sunrise.toISOString(),
    sunset: sunset.toISOString(),
    limits: { maxRules: MAX_RULES },
  };
}

function init() {
  setInterval(tick, TICK_MS);
  tick();
}

module.exports = { init, getState, setSchedule };
