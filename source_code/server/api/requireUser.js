/**
 * requireUser — Express middleware for logged-in-only routes.
 * ─────────────────────────────────────────────────────────────────
 * The token is the one the web app keeps after login (a user's id — what
 * /lights takes as its password, see services/lights.js's
 * validatePassword()), sent as `Authorization: Bearer <token>` so GETs
 * work too.
 */

const lightsSvc = require('../services/lights');

async function requireUser(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || !await lightsSvc.validatePassword(token)) {
    return res.status(401).json({ ok: false, error: 'Unauthorized' });
  }
  next();
}

module.exports = requireUser;
