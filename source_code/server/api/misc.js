/**
 * Misc Routes
 * ─────────────────────────────────────────────────────────────────
 * GET  /              App name
 * GET  /ping          Heartbeat
 * GET  /cb            SmartThings OAuth callback
 * GET  /users         List users' names              (logged in)
 * GET  /settings      Get settings (tokens stripped)  (logged in)
 * POST /settings      Update a setting                (logged in)
 */

const router      = require('express').Router();
const User        = require('../db/userModel');
const settingsSvc = require('../services/settings');
const lightsSvc   = require('../services/lights');

// Logged-in users only: settings hold the registration whitelist, who's
// home and every schedule, and writing them could add anyone to the
// whitelist. The token is the one the app keeps after login (what /lights
// takes as its password), sent as a Bearer header since a GET has no body.
async function requireUser(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
  if (!token || !await lightsSvc.validatePassword(token)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  next();
}

router.get('/', (req, res) => res.send(process.env.APP_NAME));

router.get('/ping', (req, res) => res.json(Date.now()));

router.get('/cb', (req, res) => {
  console.log('[OAuth] Callback hit');
  res.json('callback hit');
});

// ── Users ────────────────────────────────────────────────────────────────────────

// Names only — a user's id is their login token (see validatePassword()),
// so it never goes out here.
router.get('/users', requireUser, async (req, res) => {
  try {
    const users = await User.find({}, { email: 1 }).lean();
    res.json(users.map(u => ({
      name: u.email.substring(0, u.email.indexOf('@')),
    })));
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch users' });
  }
});

// ── Settings ──────────────────────────────────────────────────────────────────────

router.get('/settings', requireUser, (req, res) => {
  const { accessToken, refreshToken, $isNew, $__, _doc, ...safe } = settingsSvc.get();
  res.json(safe);
});

router.post('/settings', requireUser, async (req, res) => {
  const { key, value } = req.body;
  if (!key) return res.status(400).json({ error: 'Key is required' });
  try {
    await settingsSvc.updateSetting(key, value);
    res.json({ success: true }); // not the updated doc — it holds the SmartThings tokens
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
