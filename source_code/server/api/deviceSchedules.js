/**
 * Device Schedule Routes (see services/deviceSchedules.js)
 * ─────────────────────────────────────────────────────────────────
 * GET  /device-schedules            — { devices: { [deviceId]: { label, rules, next, lastFailure } }, sunrise, sunset, limits }
 * POST /device-schedules/:deviceId  — { label, rules, password } replace one device's rules ([] removes its schedule)
 *
 * The POST needs the same password as POST /lights — a schedule switches
 * the device just like a tap does. It responds with the same `state` shape
 * as GET, like the maintenance routes.
 */

const router = require('express').Router();
const deviceSchedules = require('../services/deviceSchedules');
const lightsSvc = require('../services/lights');

router.get('/device-schedules', (req, res) => {
  res.json(deviceSchedules.getState());
});

router.post('/device-schedules/:deviceId', async (req, res) => {
  const { label, rules, password } = req.body;
  if (!await lightsSvc.validatePassword(password)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  try {
    await deviceSchedules.setSchedule(req.params.deviceId, label, rules);
    res.json({ ok: true, state: deviceSchedules.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

module.exports = router;
