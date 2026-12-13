/**
 * Alexa Route (see services/alexa.js and source_code/alexa/README.md)
 * ─────────────────────────────────────────────────────────────────
 * POST /alexa — an Alexa Smart Home directive, forwarded by the skill's AWS
 *               Lambda. Always answers with an Alexa event (a Response,
 *               StateReport, Discover.Response or ErrorResponse).
 *
 * Two checks, both required:
 *   1. x-alexa-secret header = ALEXA_PROXY_SECRET, so only our Lambda gets
 *      as far as asking Amazon about a token.
 *   2. The Login with Amazon token in the directive belongs to an allowed
 *      Amazon account (services/alexaAuth.js).
 */

const crypto = require('crypto');
const router = require('express').Router();
const alexa = require('../services/alexa');
const alexaAuth = require('../services/alexaAuth');

const MIN_SECRET_LEN = 16;

function secretMatches(req) {
  const expected = process.env.ALEXA_PROXY_SECRET || '';
  const given = String(req.headers['x-alexa-secret'] || '');
  if (expected.length < MIN_SECRET_LEN || given.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

// Discovery carries the token in the payload, AcceptGrant as the grantee,
// everything else on the endpoint.
function tokenOf(directive) {
  return directive.endpoint?.scope?.token || directive.payload?.scope?.token || directive.payload?.grantee?.token;
}

router.post('/alexa', async (req, res) => {
  const directive = req.body?.directive;
  if (!directive?.header?.namespace) return res.status(400).json({ error: 'Not an Alexa directive' });

  if (!secretMatches(req)) {
    console.warn('[Alexa] Rejected a directive with a missing or wrong x-alexa-secret.');
    return res.status(403).json(alexa.errorResponse(directive, 'INVALID_AUTHORIZATION_CREDENTIAL', 'Bad proxy secret'));
  }
  try {
    await alexaAuth.verify(tokenOf(directive));
  } catch (err) {
    console.warn(`[Alexa] Account check failed: ${err.message}`);
    return res.json(alexa.errorResponse(directive, err.type || 'INVALID_AUTHORIZATION_CREDENTIAL', err.message));
  }
  res.json(await alexa.handle(directive));
});

module.exports = router;
