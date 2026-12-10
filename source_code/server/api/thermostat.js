/**
 * Thermostat Routes
 * ─────────────────────────────────────────────────────────────────
 * GET  /thermostat                 — full 4-zone air-handler state (zones,
 *                                     mode, rates, last cost decision,
 *                                     activeSystem — see below)
 * POST /thermostat/zone/:id        — { target?, on? } set desired temp and/or on/off
 * POST /thermostat/zone/:id/schedule — { schedule } weekly grid for one zone
 * POST /thermostat/zone/:id/balance  — { balancePercent, password } damper balancing
 *                                     (0-100) — restricted to pete.buo@gmail.com only,
 *                                     see isAuthorizedUser() below
 * POST /thermostat/zone/:id/manual-heat — { on, password } manual "force heat
 *                                     on now" override, max 4h (MANUAL_HEAT_MS
 *                                     in thermostat.js) before it auto-clears —
 *                                     restricted to pete.buo@gmail.com only,
 *                                     see isAuthorizedUser() below
 * POST /thermostat/mode            — { mode: 'auto'|'gas'|'electric'|'air' }
 * POST /thermostat/rates           — { gasPricePerTherm?, elecPricePerKwh?, gasAfue? }
 * POST /thermostat/availability    — { source: 'gas'|'electric'|'air', available: boolean }
 * GET  /thermostat/zone/:id/history  — ?from=<ms>&to=<ms> raw points + duty-cycle/
 *                                     short-cycling analysis for that window (zoneHistory.js) —
 *                                     window capped to 7 days back, matching the TTL that
 *                                     actually bounds how much history exists at all
 *
 * GET  /thermostat/static-pressure — duct static pressure, fan step, filter gauge
 *                                     (staticPressure.js)
 * GET  /thermostat/static-pressure/history — daily filter % / max TESP / minutes per step
 * POST /thermostat/static-pressure/settings — { mode? ('off' | 'auto'), ch23?, maxTespIn?,
 *                                     reliefMaxPercent? (0-100), filterChangeRatio?,
 *                                     invert?: { tesp?, filter? },
 *                                     password } — restricted like balance below
 * POST /thermostat/static-pressure/baseline — { value?, password } override the
 *                                     learned baseline by hand, or no value to clear it
 *                                     and relearn — restricted (normally never needed)
 * POST /thermostat/static-pressure/new-filter — {} anyone: reset the filter gauge by
 *                                     hand (filter changes are normally detected)
 *
 * GET  /thermostat/boiler          — the separate gas boiler's state — a
 *                                     distinct hydronic plant, but as of a
 *                                     real re-piping of its plumbing it now
 *                                     serves the exact same 4 zones as GET
 *                                     /thermostat (Primary Suite / Upstairs /
 *                                     Downstairs / Office, matching ids —
 *                                     see boiler.js)
 * POST /thermostat/boiler/zone/:id — { target?, on? }
 * POST /thermostat/boiler/zone/:id/schedule — { schedule }
 * POST /thermostat/boiler/zone/:id/manual-heat — { on, password } same manual
 *                                     override as above, boiler side — see
 *                                     boiler.js's setManualHeat()
 *
 * `activeSystem` on GET /thermostat ('air-handler' | 'boiler') tells the
 * frontend which of the two PLANTS is actually live right now — tracks
 * resolveActiveSource()'s live decision (the pinned mode itself, or the
 * nightly cost comparison's pick in 'auto' mode): gas means the boiler is
 * in charge, anything else means the air handler is. Both endpoints' data
 * is always available regardless of which is active, so the frontend can
 * render whichever card set applies without a separate "is this system on"
 * check. (Renamed from the historical '3zone'/'4zone' internal token
 * names — both plants serve 4 zones, so those never meant anything
 * descriptive — see thermostat.js's own getActiveSystem() comment for the
 * real bug that motivated actually reading resolveActiveSource() here
 * instead of just checking `mode === 'gas'` directly.)
 *
 * Every mutation responds with the same `state` shape as its GET route
 * (not the raw settings blob) so the frontend can apply it directly as the
 * new source of truth instead of firing a separate GET right after — that
 * extra round-trip was racing with the optimistic update and causing the
 * UI to visibly flicker back to the old value before catching up.
 */

const router = require('express').Router();
const thermostatSvc = require('../services/thermostat');
const boilerSvc = require('../services/boiler');
const zoneHistorySvc = require('../services/zoneHistory');
const staticPressureSvc = require('../services/staticPressure');
const User = require('../db/userModel');

const MAX_HISTORY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000; // matches zoneHistory.js's own TTL — nothing older ever exists to return anyway

// A couple of controls here are risky/annoying enough (a mis-set airflow
// balance, a manual "force heat on" override that ignores target/temperature
// entirely) that they're worth locking to one person rather than the
// household-wide PASSWORD secret every other privileged route accepts (see
// lightsSvc.validatePassword) — a mistake on either is easy to not notice
// and annoying for everyone else to live with in the meantime. `password`
// here is the same value the frontend already stores as "token" post-login
// (see web/src/api/index.js) — it's actually the user's Mongo _id, not a
// real password; same convention as every other auth check in this
// codebase, just resolved one step further to the account's email instead
// of stopping at "any valid user."
const RESTRICTED_ALLOWED_EMAIL = 'pete.buo@gmail.com';
async function isAuthorizedUser(password) {
  if (!password) return false;
  try {
    const user = await User.findById(password);
    return user?.email?.toLowerCase() === RESTRICTED_ALLOWED_EMAIL;
  } catch {
    return false; // password wasn't a valid ObjectId, or lookup failed
  }
}

router.get('/thermostat', (req, res) => {
  res.json(thermostatSvc.getState());
});

router.post('/thermostat/zone/:id', async (req, res) => {
  try {
    const { target, on } = req.body;
    await thermostatSvc.setZone(req.params.id, { target, on });
    res.json({ ok: true, state: thermostatSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/zone/:id/schedule', async (req, res) => {
  try {
    const { schedule } = req.body;
    if (!Array.isArray(schedule)) {
      return res.status(400).json({ ok: false, error: 'schedule must be an array' });
    }
    await thermostatSvc.setZoneSchedule(req.params.id, schedule);
    res.json({ ok: true, state: thermostatSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/zone/:id/balance', async (req, res) => {
  if (!await isAuthorizedUser(req.body.password)) {
    return res.status(403).json({ ok: false, error: 'Only pete.buo@gmail.com can change damper balance.' });
  }
  try {
    await thermostatSvc.setZoneBalance(req.params.id, req.body.balancePercent);
    res.json({ ok: true, state: thermostatSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/zone/:id/manual-heat', async (req, res) => {
  if (!await isAuthorizedUser(req.body.password)) {
    return res.status(403).json({ ok: false, error: 'Only pete.buo@gmail.com can force heat manually.' });
  }
  if (typeof req.body.on !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'on must be a boolean' });
  }
  try {
    await thermostatSvc.setManualHeat(req.params.id, req.body.on);
    res.json({ ok: true, state: thermostatSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.get('/thermostat/zone/:id/history', async (req, res) => {
  try {
    const to = req.query.to ? Number(req.query.to) : Date.now();
    const from = req.query.from ? Number(req.query.from) : to - 24 * 60 * 60 * 1000;
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
      return res.status(400).json({ ok: false, error: 'from/to must be valid millisecond timestamps with to > from' });
    }
    // Clamp rather than reject — a frontend day-picker drifting slightly
    // past the 7-day boundary (e.g. a stale "oldest day" button) should
    // just get whatever's actually still there, not an error.
    const clampedFrom = Math.max(from, Date.now() - MAX_HISTORY_WINDOW_MS);
    const data = await zoneHistorySvc.getHistoryWithAnalysis(req.params.id, clampedFrom, to);
    res.json({ ok: true, ...data });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/mode', async (req, res) => {
  try {
    await thermostatSvc.setMode(req.body.mode);
    res.json({ ok: true, state: thermostatSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/rates', async (req, res) => {
  try {
    await thermostatSvc.setRates(req.body);
    res.json({ ok: true, state: thermostatSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/availability', async (req, res) => {
  try {
    const { source, available } = req.body;
    if (typeof available !== 'boolean') {
      return res.status(400).json({ ok: false, error: 'available must be a boolean' });
    }
    await thermostatSvc.setAvailability(source, available);
    res.json({ ok: true, state: thermostatSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ── Static pressure autopilot + filter gauge (see staticPressure.js) ───────
// Fan-step mode, Channel 23 and the baseline change how hard the blower
// pushes, so they get the same one-person restriction as damper balance.
// The filter-gauge reset is open to anyone (it's only a fallback — filter
// changes are detected from the pressure drop).
router.get('/thermostat/static-pressure', (req, res) => {
  res.json(staticPressureSvc.getState());
});

router.get('/thermostat/static-pressure/history', (req, res) => {
  res.json({ ok: true, days: staticPressureSvc.getHistory() });
});

router.post('/thermostat/static-pressure/settings', async (req, res) => {
  if (!await isAuthorizedUser(req.body.password)) {
    return res.status(403).json({ ok: false, error: 'Only pete.buo@gmail.com can change fan-step settings.' });
  }
  try {
    const { mode, ch23, maxTespIn, reliefMaxPercent, filterChangeRatio, invert } = req.body;
    await staticPressureSvc.setOptions({ mode, ch23, maxTespIn, reliefMaxPercent, filterChangeRatio, invert });
    res.json({ ok: true, state: staticPressureSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/static-pressure/baseline', async (req, res) => {
  if (!await isAuthorizedUser(req.body.password)) {
    return res.status(403).json({ ok: false, error: 'Only pete.buo@gmail.com can set the pressure baseline.' });
  }
  try {
    await staticPressureSvc.setBaseline(req.body.value);
    res.json({ ok: true, state: staticPressureSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/static-pressure/new-filter', async (req, res) => {
  try {
    await staticPressureSvc.resetFilter();
    res.json({ ok: true, state: staticPressureSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// ── Gas boiler (separate hydronic system, same 4 zones — see boiler.js) ────
router.get('/thermostat/boiler', (req, res) => {
  res.json(boilerSvc.getState());
});

router.post('/thermostat/boiler/zone/:id', async (req, res) => {
  try {
    const { target, on } = req.body;
    await boilerSvc.setZone(req.params.id, { target, on });
    res.json({ ok: true, state: boilerSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/boiler/zone/:id/schedule', async (req, res) => {
  try {
    const { schedule } = req.body;
    if (!Array.isArray(schedule)) {
      return res.status(400).json({ ok: false, error: 'schedule must be an array' });
    }
    await boilerSvc.setZoneSchedule(req.params.id, schedule);
    res.json({ ok: true, state: boilerSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/thermostat/boiler/zone/:id/manual-heat', async (req, res) => {
  if (!await isAuthorizedUser(req.body.password)) {
    return res.status(403).json({ ok: false, error: 'Only pete.buo@gmail.com can force heat manually.' });
  }
  if (typeof req.body.on !== 'boolean') {
    return res.status(400).json({ ok: false, error: 'on must be a boolean' });
  }
  try {
    await boilerSvc.setManualHeat(req.params.id, req.body.on);
    res.json({ ok: true, state: boilerSvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

module.exports = router;
