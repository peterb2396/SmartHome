/**
 * Smart Plug Schedule Routes (see services/plugSchedules.js)
 * ─────────────────────────────────────────────────────────────────
 * GET  /plug-schedules            — { plugs: { [deviceId]: { label, rules, next, lastFailure } }, sunrise, sunset, limits }
 * POST /plug-schedules/:deviceId  — { label, rules, password } replace one plug's rules ([] removes its schedule)
 *
 * The POST needs the same password as POST /lights — a schedule switches
 * the plug just like a tap does. It responds with the same `state` shape
 * as GET, like the maintenance routes.
 */

const router = require('express').Router();
const plugSchedules = require('../services/plugSchedules');
const lightsSvc = require('../services/lights');

router.get('/plug-schedules', (req, res) => {
  res.json(plugSchedules.getState());
});

router.post('/plug-schedules/:deviceId', async (req, res) => {
  const { label, rules, password } = req.body;
  if (!await lightsSvc.validatePassword(password)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    await plugSchedules.setSchedule(req.params.deviceId, label, rules);
    res.json({ ok: true, state: plugSchedules.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

module.exports = router;
