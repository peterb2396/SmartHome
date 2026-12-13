/**
 * Alexa Smart Home skill — AWS Lambda pass-through
 * ─────────────────────────────────────────────────────────────────
 * Alexa smart home skills can only call an AWS Lambda, so this forwards
 * every directive to the home server and returns its answer. All the logic
 * lives there (server/services/alexa.js); see ../README.md for setup.
 *
 * Environment variables:
 *   SMARTHOME_URL        e.g. https://server.153home.online/alexa
 *   ALEXA_PROXY_SECRET   same value as the server's ALEXA_PROXY_SECRET
 *
 * Runtime: Node.js 20.x (built-in fetch). Handler: index.handler.
 * Timeout: 8 seconds, Alexa's own limit.
 */

const SERVER_TIMEOUT_MS = 6500; // leaves time to answer Alexa ourselves if the server doesn't

function bridgeUnreachable(directive, message) {
  const { correlationToken } = directive?.header || {};
  const { endpointId, scope } = directive?.endpoint || {};
  return {
    event: {
      header: {
        namespace: 'Alexa', name: 'ErrorResponse', messageId: crypto.randomUUID(), payloadVersion: '3',
        ...(correlationToken && { correlationToken }),
      },
      ...(endpointId && { endpoint: { ...(scope && { scope }), endpointId } }),
      payload: { type: 'BRIDGE_UNREACHABLE', message },
    },
  };
}

export const handler = async (event) => {
  try {
    const res = await fetch(process.env.SMARTHOME_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-alexa-secret': process.env.ALEXA_PROXY_SECRET || '' },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(SERVER_TIMEOUT_MS),
    });
    const body = await res.json().catch(() => null);
    if (body?.event) return body;
    console.error(`Server answered HTTP ${res.status} without an Alexa event`);
    return bridgeUnreachable(event.directive, `Home server answered HTTP ${res.status}`);
  } catch (err) {
    console.error('Home server unreachable:', err.message);
    return bridgeUnreachable(event.directive, `Home server unreachable: ${err.message}`);
  }
};
