/**
 * Garage Door Routes (see services/garageDoors.js) — logged in only
 * ─────────────────────────────────────────────────────────────────
 * GET    /garage-doors            — [{ id, name, position, moving, relay, sensor }]
 * POST   /garage-doors            — { id, name, relay: { address, channel }, sensor, pulseMs?, travelSeconds? } add/replace a door
 * DELETE /garage-doors/:id        — remove a door
 * POST   /garage-doors/:id/open   — open it (no-op if already open)
 * POST   /garage-doors/:id/close  — close it (no-op if already closed)
 *
 * Every response carries the same `state` list as GET.
 */

const router = require('express').Router();
const garageDoors = require('../services/garageDoors');
const requireUser = require('./requireUser');

function send(res, extra = {}) {
  res.json({ ok: true, ...extra, state: garageDoors.getState() });
}

function fail(res, err) {
  const status = err.code === 'NO_SUCH_DOOR' ? 404 : err.code === 'BUSY' ? 409 : 400;
  res.status(status).json({ ok: false, error: err.message });
}

router.get('/garage-doors', requireUser, (req, res) => {
  res.json(garageDoors.getState());
});

router.post('/garage-doors', requireUser, async (req, res) => {
  try {
    await garageDoors.setDoor(req.body || {});
    send(res);
  } catch (err) {
    fail(res, err);
  }
});

router.delete('/garage-doors/:id', requireUser, async (req, res) => {
  try {
    await garageDoors.removeDoor(req.params.id);
    send(res);
  } catch (err) {
    fail(res, err);
  }
});

for (const [action, want] of [['open', 'open'], ['close', 'closed']]) {
  router.post(`/garage-doors/:id/${action}`, requireUser, async (req, res) => {
    try {
      const { changed } = await garageDoors.move(req.params.id, want, 'the web app');
      send(res, { changed });
    } catch (err) {
      fail(res, err);
    }
  });
}

module.exports = router;
