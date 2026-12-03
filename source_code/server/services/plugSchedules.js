/**
 * Smart Plug Schedules
 * ─────────────────────────────────────────────────────────────────
 * Turns SmartThings smart plugs on or off at set times. Runs here on the
 * Pi, so a schedule works with no browser open. Each plug has a list of
 * rules — "turn on|off at HH:mm|sunrise|sunset on these weekdays". Rules
 * are events, not windows: between them a plug stays however it was last
 * left, so switching it by hand on the Lights page is never fought.
 *
 * ── Firing ─────────────────────────────────────────────────────────
 * A rule fires once per day, on the first tick at or after its time. If
 * that fails (SmartThings unreachable, plug offline) or the server was
 * down, it's retried every tick for up to CATCH_UP_MS after its time, then
 * dropped — a plug never flips hours late. The last day each rule fired is
 * persisted, so a restart never re-runs one that already did. Saving a new
 * or changed rule marks its already-passed occurrences as done, so it
 * starts from its next one instead of firing the moment it's saved.
 *
 * Sunrise/sunset come from astro.sunTimes(), computed locally for the
 * house's location.
 *
 * Storage: settings keys
 *   'plugSchedules'    — { [deviceId]: { label, rules: [{ id, action: 'on'|'off', at: 'HH:mm'|'sunrise'|'sunset', days: [0-6, Sunday = 0] }] } }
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
// when it was due), cleared when that rule next succeeds. Memory only: it's for the Lights page to show,
// not for deciding anything.
const failures = {};
let ticking = false;

function getSchedules() {
  return settingsSvc.get()?.plugSchedules || {};
}

function getRuns() {
  return settingsSvc.get()?.plugScheduleRuns || {};
}

// Every write is read-modify-write on the same two blobs — serialized so a
// rule firing while its plug's schedule is being saved can't undo either.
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
  if (SUN_EVENTS.includes(rule.at)) return `at ${rule.at}`;
  return `at ${moment(rule.at, 'HH:mm').format('h:mm A')}`;
}

function sameRule(a, b) {
  return a.action === b.action && a.at === b.at && a.days.join() === b.days.join();
}

function normalizeRules(input, existing) {
  if (!Array.isArray(input)) throw new Error('rules must be an array');
  if (input.length > MAX_RULES) throw new Error(`A plug can have at most ${MAX_RULES} schedule rules`);
  const existingIds = new Set(existing.map(r => r.id));
  return input.map(r => {
    if (r?.action !== 'on' && r?.action !== 'off') throw new Error('Each rule must turn the plug on or off');
    if (!SUN_EVENTS.includes(r.at) && !TIME_RE.test(r.at)) throw new Error(`"${r.at}" isn't a time (HH:mm), sunrise or sunset`);
    if (!Array.isArray(r.days) || !r.days.length || !r.days.every(d => Number.isInteger(d) && d >= 0 && d <= 6)) {
      throw new Error('Each rule needs at least one day');
    }
    return {
      id: existingIds.has(r.id) ? r.id : crypto.randomUUID(),
      action: r.action,
      at: r.at,
      days: [...new Set(r.days)].sort((a, b) => a - b),
    };
  });
}

// Replaces one plug's rules. An empty list removes its schedule.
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
    await smartthings.sendCommands(deviceId, [{ capability: 'switch', command: rule.action }]);
  } catch (err) {
    const firstFailure = failures[rule.id]?.date !== key;
    failures[rule.id] = { date: key, at: fire.toISOString(), message: err.message };
    if (firstFailure) {
      console.warn(`[PlugSchedule] Couldn't turn ${label} ${rule.action} (${describe(rule)}): ${err.message} — retrying for up to ${CATCH_UP_MS / 60000} min.`);
    }
    return;
  }
  delete failures[rule.id];
  await markRun(deviceId, rule.id, key);
  console.log(`[PlugSchedule] Turned ${label} ${rule.action} (${describe(rule)}).`);
}

async function tick() {
  if (ticking) return; // a slow SmartThings call can outlast TICK_MS
  ticking = true;
  try {
    const now = moment();
    const runs = getRuns();
    const due = [];
    for (const [deviceId, plug] of Object.entries(getSchedules())) {
      for (const rule of plug.rules) {
        // Yesterday too — a rule just before midnight can still be catching up after it.
        for (const offset of [1, 0]) {
          const day = moment(now).subtract(offset, 'days').startOf('day');
          const key = dateKey(day);
          const fire = fireTimeOn(rule, day);
          if (!fire || fire.isAfter(now) || now.diff(fire) > CATCH_UP_MS) continue;
          if (runs[rule.id] >= key) continue;
          due.push({ deviceId, label: plug.label, rule, key, fire });
        }
      }
    }
    // Oldest first, so when two rules for one plug are both due the later one wins.
    due.sort((a, b) => a.fire - b.fire);
    for (const job of due) await run(job);
  } catch (err) {
    console.error('[PlugSchedule] Tick failed:', err.message);
  } finally {
    ticking = false;
  }
}

// The soonest upcoming fire across a plug's rules, up to a week ahead.
function nextEvent(rules, now) {
  for (let offset = 0; offset <= 7; offset++) {
    const day = moment(now).add(offset, 'days').startOf('day');
    let best = null;
    for (const rule of rules) {
      const fire = fireTimeOn(rule, day);
      if (fire && fire.isAfter(now) && (!best || fire.isBefore(best.fire))) best = { fire, rule };
    }
    // Every fire on `day` is earlier than any on a later day.
    if (best) return { at: best.fire.toISOString(), action: best.rule.action, sun: SUN_EVENTS.includes(best.rule.at) ? best.rule.at : null };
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
  const plugs = {};
  for (const [deviceId, plug] of Object.entries(getSchedules())) {
    plugs[deviceId] = {
      label: plug.label,
      rules: plug.rules,
      next: nextEvent(plug.rules, now),
      lastFailure: lastFailure(plug.rules),
    };
  }
  return {
    plugs,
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
