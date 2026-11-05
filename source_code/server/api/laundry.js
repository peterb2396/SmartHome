/**
 * Laundry Routes — dryer lint-trap reminder (see services/laundry.js)
 * ─────────────────────────────────────────────────────────────────
 * GET  /laundry            — { lintThreshold, dryerCompletions, lintDue, lastCompletionAt, lastResetAt, dryerFound, node: { online, doorOpen } }
 * POST /laundry/threshold  — { lintThreshold } loads before the light comes on
 * POST /laundry/reset      — zero the count, same as the node's reset button
 *
 * Mutations respond with the same `state` shape as GET, like the
 * maintenance routes.
 */

const router = require('express').Router();
const laundrySvc = require('../services/laundry');

router.get('/laundry', (req, res) => {
  res.json(laundrySvc.getState());
});

router.post('/laundry/threshold', async (req, res) => {
  try {
    await laundrySvc.setThreshold(req.body.lintThreshold);
    res.json({ ok: true, state: laundrySvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

router.post('/laundry/reset', async (req, res) => {
  try {
    await laundrySvc.resetCount('web app');
    res.json({ ok: true, state: laundrySvc.getState() });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

module.exports = router;
