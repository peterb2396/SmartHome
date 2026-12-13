/**
 * Alexa account check
 * ─────────────────────────────────────────────────────────────────
 * The Alexa skill's account linking uses Login with Amazon (LWA), so every
 * directive carries an LWA access token for the Amazon account that linked
 * the skill. verify() confirms with Amazon that the token was issued to OUR
 * security profile (tokeninfo "aud" = ALEXA_LWA_CLIENT_ID), then reads the
 * account's email and lets it in only if it's a user of this app or listed
 * in ALEXA_ALLOWED_EMAILS (comma-separated). Results are cached briefly so a
 * burst of directives costs one round trip to Amazon.
 */

const axios = require('axios');
const User = require('../db/userModel');

const TOKENINFO_URL = 'https://api.amazon.com/auth/o2/tokeninfo';
const PROFILE_URL = 'https://api.amazon.com/user/profile';
const TIMEOUT_MS = 4000; // Alexa wants an answer within 8 s, end to end
const CACHE_MS = 5 * 60 * 1000;
const CACHE_MAX = 50;

const cache = new Map(); // token -> { email, until }

// `type` is the Alexa error type the caller should answer with.
function authError(type, message) {
  return Object.assign(new Error(message), { type });
}

function lwaError(err) {
  const description = String(err.response?.data?.error_description || err.message);
  if (/expired/i.test(description)) return authError('EXPIRED_AUTHORIZATION_CREDENTIAL', description);
  if (err.response) return authError('INVALID_AUTHORIZATION_CREDENTIAL', description);
  return authError('INTERNAL_ERROR', `Login with Amazon unreachable: ${description}`);
}

async function isAllowedEmail(email) {
  const allowed = (process.env.ALEXA_ALLOWED_EMAILS || '').split(',').map(e => e.trim().toLowerCase()).filter(Boolean);
  if (allowed.includes(email)) return true;
  const escaped = email.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return !!(await User.exists({ email: new RegExp(`^${escaped}$`, 'i') }));
}

// Resolves { email } or throws an error with an Alexa `type`.
async function verify(token) {
  if (!token) throw authError('INVALID_AUTHORIZATION_CREDENTIAL', 'No access token in the directive');
  const clientId = process.env.ALEXA_LWA_CLIENT_ID;
  if (!clientId) throw authError('INTERNAL_ERROR', 'ALEXA_LWA_CLIENT_ID is not set on the server');

  const hit = cache.get(token);
  if (hit && Date.now() < hit.until) return { email: hit.email };

  let info;
  let profile;
  try {
    ({ data: info } = await axios.get(TOKENINFO_URL, { params: { access_token: token }, timeout: TIMEOUT_MS }));
    if (info.aud !== clientId) throw authError('INVALID_AUTHORIZATION_CREDENTIAL', 'Token was issued to a different app');
    ({ data: profile } = await axios.get(PROFILE_URL, { headers: { Authorization: `Bearer ${token}` }, timeout: TIMEOUT_MS }));
  } catch (err) {
    throw err.type ? err : lwaError(err);
  }

  const email = String(profile.email || '').toLowerCase();
  if (!email || !await isAllowedEmail(email)) {
    throw authError('INVALID_AUTHORIZATION_CREDENTIAL', `Amazon account ${email || profile.user_id} isn't allowed to control this home`);
  }

  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(token, { email, until: Date.now() + CACHE_MS });
  return { email };
}

module.exports = { verify };
