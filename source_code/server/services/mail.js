const axios = require('axios');

// ── Email via Resend ───────────────────────────────────────────────────────────
// Login and password-reset codes go out through Resend's HTTP API
// (resend.com — free plan: 3,000 emails/month, 100/day), so no mailbox of
// our own is needed. Env:
//   RESEND_API_KEY  the API key (re_...)
//   MAIL_FROM       sender, e.g. "SmartHome <no-reply@153home.online>" — its
//                   domain must be verified in Resend. Until one is, this
//                   falls back to Resend's sandbox sender, which only
//                   delivers to the address the Resend account signed up with.
const RESEND_URL = 'https://api.resend.com/emails';
const SANDBOX_FROM = 'onboarding@resend.dev';
const MAIL_TIMEOUT_MS = 10000;

/**
 * Send a plain-text email.
 * @param {string} to       Recipient
 * @param {string} subject
 * @param {string} text
 * @returns {Promise<boolean>} whether Resend accepted it
 */
async function sendMail(to, subject, text) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.error('[Mail] RESEND_API_KEY is not set — cannot send email.');
    return false;
  }
  const from = process.env.MAIL_FROM || `${process.env.APP_NAME || 'SmartHome'} <${SANDBOX_FROM}>`;
  try {
    await axios.post(RESEND_URL, { from, to, subject, text }, {
      headers: { Authorization: `Bearer ${key}` },
      timeout: MAIL_TIMEOUT_MS,
    });
    return true;
  } catch (err) {
    // Not the subject — it carries the code.
    console.error('[Mail] Resend rejected the email:', err.response?.data?.message || err.message);
    return false;
  }
}

/**
 * Push a notification via Bark app.
 * @param {string} msg
 * @param {string} title
 */
async function sendPush(msg, title = "Alert") {
  const key = process.env.BARK_DEVICE_KEY;
  if (!key) return;

  const url =
    `https://api.day.app/${key}/` +
    `${encodeURIComponent(title)}/` +
    `${encodeURIComponent(msg)}`;

  try {
    const res = await axios.get(url, {
      params: { group: "home", sound: "minuet" },
      timeout: 8000,
    });
    console.log("[Push] Bark response:", res.data);
  } catch (err) {
    console.error("[Push] Error:", err.response?.data || err.message);
  }
}

module.exports = { sendMail, sendPush };
