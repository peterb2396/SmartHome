/**
 * Sound Routes
 * ─────────────────────────────────────────────────────────────────
 * GET    /sound                       — zones (channelId/channelName,
 *                                      hardware-reported activeSource,
 *                                      location), Spotify channels,
 *                                      per-location channel summary, and
 *                                      each channel's librespot state —
 *                                      one response so the frontend
 *                                      doesn't need multiple requests.
 * POST   /sound/zone/:id              — { channelId: number|null } tune a zone
 * POST   /sound/location/:locationId  — { channelId: number|null } tune every zone in it
 * POST   /sound/channels              — { name } add a channel (its own Spotify speaker)
 * PATCH  /sound/channels/:id          — { name } rename one
 * DELETE /sound/channels/:id          — remove one; its zones go to none
 *
 * Every mutation responds with the same `state` shape as GET /sound. See
 * services/sound.js for the channel design and the 3-tier local-priority
 * design — this file only ever picks a zone's Spotify channel (zones have
 * no volume — it's set at the source); which input a zone actually plays
 * is decided by that zone's own hardware, not commanded from here.
 * sound.js keeps spotify.js's librespot instances in step on every change.
 */

const router = require('express').Router();
const soundSvc = require('../services/sound');
const spotifySvc = require('../services/spotify');

function getFullState() {
  return { ...soundSvc.getState(), spotify: spotifySvc.getState() };
}

// null/undefined = none; anything else must be a whole number (validated
// as a real channel by sound.js).
function parseChannelId(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isInteger(n)) throw new Error('channelId must be a channel id or null');
  return n;
}

function mutation(handler) {
  return async (req, res) => {
    try {
      await handler(req);
      res.json({ ok: true, state: getFullState() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  };
}

router.get('/sound', (req, res) => {
  res.json(getFullState());
});

router.post('/sound/zone/:id', mutation(req => soundSvc.setZoneChannel(req.params.id, parseChannelId(req.body.channelId))));
router.post('/sound/location/:locationId', mutation(req => soundSvc.setLocationChannel(req.params.locationId, parseChannelId(req.body.channelId))));
router.post('/sound/channels', mutation(req => soundSvc.addChannel(req.body.name)));
router.patch('/sound/channels/:id', mutation(req => soundSvc.renameChannel(parseChannelId(req.params.id), req.body.name)));
router.delete('/sound/channels/:id', mutation(req => soundSvc.removeChannel(parseChannelId(req.params.id))));

module.exports = router;
