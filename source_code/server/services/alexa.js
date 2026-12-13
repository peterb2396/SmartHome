/**
 * Alexa Smart Home
 * ─────────────────────────────────────────────────────────────────
 * Answers Alexa Smart Home API (v3) directives. The skill's AWS Lambda
 * (source_code/alexa/lambda) forwards each one to POST /alexa, which checks
 * the account (alexaAuth.js) and calls handle() here — see
 * source_code/alexa/README.md for setting the skill up. What Alexa sees:
 *
 *   plug:<deviceId>  SMARTPLUG    SmartThings smart plugs, on/off. Not the
 *                                 lights: they already reach Alexa through
 *                                 their own skill.
 *   zone:<zoneId>    THERMOSTAT   each thermostat zone: target 60-75 °F,
 *                                 on/off, current temperature
 *   garage:<doorId>  GARAGE_DOOR  each door in garageDoors.js, open/close
 *                                 (Alexa itself asks before opening one)
 *
 * Every answer is built from live state, and nothing is pushed to Alexa (no
 * proactive reports), so a new plug or door appears after "Alexa, discover
 * devices".
 *
 * Zone modes: a zone has one target and the system decides heat vs cool
 * itself (climateGate.js), so Alexa's mode is reported as whichever way the
 * zone is working — HEAT or COOL — or OFF when the zone is switched off.
 * Asking for HEAT, COOL or AUTO switches the zone on; it doesn't force the
 * direction. Setting a temperature also switches the zone on, and is a hold
 * until the zone's next schedule change, the same as the dial and the app.
 */

const crypto = require('crypto');
const smartthings = require('./smartthings');
const thermostat = require('./thermostat');
const garageDoors = require('./garageDoors');
const climateGate = require('./climateGate');
const astro = require('./astro');

const MANUFACTURER = 'SmartHome';
const F = 'FAHRENHEIT';
const DOOR_INSTANCE = 'GarageDoor.Position';
const DOOR_MODE = { open: 'Position.Up', closed: 'Position.Down' };

class AlexaError extends Error {
  constructor(type, message, extra = {}, namespace = 'Alexa') {
    super(message);
    Object.assign(this, { type, extra, namespace });
  }
}

// ── Envelopes ───────────────────────────────────────────────────────────────

function header(namespace, name, directive) {
  const correlationToken = directive?.header?.correlationToken;
  return { namespace, name, messageId: crypto.randomUUID(), payloadVersion: '3', ...(correlationToken && { correlationToken }) };
}

function endpointOf(directive) {
  const { endpointId, scope } = directive.endpoint || {};
  return endpointId ? { ...(scope && { scope }), endpointId } : undefined;
}

function property(namespace, name, value, extra = {}) {
  return { namespace, name, ...extra, value, timeOfSample: new Date().toISOString(), uncertaintyInMilliseconds: 500 };
}

function connectivity(ok = true) {
  return property('Alexa.EndpointHealth', 'connectivity', { value: ok ? 'OK' : 'UNREACHABLE' });
}

function answer(name, directive, properties) {
  return {
    event: { header: header('Alexa', name, directive), endpoint: endpointOf(directive), payload: {} },
    context: { properties },
  };
}

function errorResponse(directive, type, message, extra = {}, namespace = 'Alexa') {
  return {
    event: {
      header: header(namespace, 'ErrorResponse', directive),
      endpoint: endpointOf(directive),
      payload: { type, message, ...extra },
    },
  };
}

// ── Discovery building blocks ───────────────────────────────────────────────

const ALEXA_INTERFACE = { type: 'AlexaInterface', interface: 'Alexa', version: '3' };

function capability(iface, version, names, extra = {}) {
  return {
    type: 'AlexaInterface', interface: iface, version, ...extra,
    properties: { supported: names.map(name => ({ name })), proactivelyReported: false, retrievable: true },
  };
}

function endpoint(endpointId, friendlyName, description, category, capabilities) {
  return {
    endpointId, manufacturerName: MANUFACTURER, friendlyName, description,
    displayCategories: [category],
    capabilities: [ALEXA_INTERFACE, ...capabilities, capability('Alexa.EndpointHealth', '3.1', ['connectivity'])],
  };
}

// ── Plugs (SmartThings) ─────────────────────────────────────────────────────

// Same test as the web app's deviceKind() (web/src/utils): only SmartThings'
// own device type tells a smart plug from an on/off light switch.
function isSmartPlug(d) {
  const category = d.components?.find(c => c.id === 'main')?.categories?.[0]?.name;
  return d.ocfDeviceType === 'oic.d.smartplug' || category === 'SmartPlug';
}

const plugs = {
  async discover() {
    const devices = await smartthings.listDevicesWithCapability(['switch']);
    return devices.filter(isSmartPlug).map(d => endpoint(
      `plug:${d.deviceId}`, d.label || d.name, 'Smart plug', 'SMARTPLUG',
      [capability('Alexa.PowerController', '3', ['powerState'])],
    ));
  },

  async state(deviceId) {
    let status;
    try {
      status = await smartthings.getDeviceStatus(deviceId);
    } catch (err) {
      throw new AlexaError('ENDPOINT_UNREACHABLE', err.message);
    }
    const main = status?.components?.main || {};
    const online = main.healthCheck?.['DeviceWatch-DeviceStatus']?.value !== 'offline';
    const on = main.switch?.switch?.value === 'on';
    return [property('Alexa.PowerController', 'powerState', on ? 'ON' : 'OFF'), connectivity(online)];
  },

  async handle(deviceId, directive) {
    const { namespace, name } = directive.header;
    if (namespace !== 'Alexa.PowerController' || (name !== 'TurnOn' && name !== 'TurnOff')) unsupported(directive);
    const on = name === 'TurnOn';
    try {
      await smartthings.sendCommands(deviceId, [{ capability: 'switch', command: on ? 'on' : 'off' }]);
    } catch (err) {
      throw new AlexaError('ENDPOINT_UNREACHABLE', err.message);
    }
    return [property('Alexa.PowerController', 'powerState', on ? 'ON' : 'OFF'), connectivity()];
  },
};

// ── Zones (thermostat.js) ───────────────────────────────────────────────────

function toFahrenheit({ value, scale }) {
  if (typeof value !== 'number') throw new AlexaError('INVALID_DIRECTIVE', 'Temperature value missing');
  if (scale === 'CELSIUS') return value * 9 / 5 + 32;
  if (scale === 'KELVIN') return (value - 273.15) * 9 / 5 + 32;
  return value;
}

function deltaToFahrenheit({ value, scale }) {
  if (typeof value !== 'number') throw new AlexaError('INVALID_DIRECTIVE', 'Temperature change missing');
  return scale === 'CELSIUS' || scale === 'KELVIN' ? value * 9 / 5 : value;
}

function getZone(zoneId) {
  const zone = thermostat.getState().zones.find(z => z.id === zoneId);
  if (!zone) throw new AlexaError('NO_SUCH_ENDPOINT', `No zone "${zoneId}"`);
  return zone;
}

function zoneMode(zone) {
  if (!zone.on) return 'OFF';
  if (zone.calling) return 'HEAT';
  if (zone.coolCalling) return 'COOL';
  const outdoor = astro.getCachedOutdoorConditions();
  return climateGate.allowedModes(outdoor?.tempF, outdoor?.stale, zone.target).heatAllowed ? 'HEAT' : 'COOL';
}

function zoneProperties(zone) {
  const props = [
    property('Alexa.ThermostatController', 'targetSetpoint', { value: zone.target, scale: F }),
    property('Alexa.ThermostatController', 'thermostatMode', zoneMode(zone)),
  ];
  if (zone.sensorOk) {
    props.push(property('Alexa.TemperatureSensor', 'temperature', { value: Math.round(zone.currentTemp * 10) / 10, scale: F }));
  }
  props.push(connectivity());
  return props;
}

// Whole degrees, inside the same 60-75 °F range the dial and app allow.
function checkTarget(targetF) {
  const rounded = Math.round(targetF);
  if (rounded < thermostat.TARGET_MIN_F || rounded > thermostat.TARGET_MAX_F) {
    throw new AlexaError('TEMPERATURE_VALUE_OUT_OF_RANGE', `${rounded}°F is outside ${thermostat.TARGET_MIN_F}-${thermostat.TARGET_MAX_F}°F`, {
      validRange: {
        minimumValue: { value: thermostat.TARGET_MIN_F, scale: F },
        maximumValue: { value: thermostat.TARGET_MAX_F, scale: F },
      },
    });
  }
  return rounded;
}

const zones = {
  async discover() {
    return thermostat.getState().zones.map(z => endpoint(
      `zone:${z.id}`, z.label, 'Zone thermostat', 'THERMOSTAT',
      [
        capability('Alexa.ThermostatController', '3.2', ['targetSetpoint', 'thermostatMode'], {
          configuration: { supportedModes: ['HEAT', 'COOL', 'OFF'], supportsScheduling: false },
        }),
        capability('Alexa.TemperatureSensor', '3', ['temperature']),
      ],
    ));
  },

  async state(zoneId) {
    return zoneProperties(getZone(zoneId));
  },

  async handle(zoneId, directive) {
    const { namespace, name } = directive.header;
    const { payload } = directive;
    const zone = getZone(zoneId);
    if (namespace !== 'Alexa.ThermostatController') unsupported(directive);

    if (name === 'SetTargetTemperature') {
      if (!payload.targetSetpoint) throw new AlexaError('INVALID_DIRECTIVE', 'Only a single target temperature is supported');
      await thermostat.setZone(zoneId, { target: checkTarget(toFahrenheit(payload.targetSetpoint)), on: true });
    } else if (name === 'AdjustTargetTemperature') {
      const target = checkTarget(zone.target + deltaToFahrenheit(payload.targetSetpointDelta || {}));
      await thermostat.setZone(zoneId, { target, on: true });
    } else if (name === 'SetThermostatMode') {
      const mode = payload.thermostatMode?.value;
      if (!['HEAT', 'COOL', 'AUTO', 'OFF'].includes(mode)) {
        throw new AlexaError('UNSUPPORTED_THERMOSTAT_MODE', `Mode ${mode} isn't supported`, {}, 'Alexa.ThermostatController');
      }
      await thermostat.setZone(zoneId, { on: mode !== 'OFF' });
    } else {
      unsupported(directive);
    }
    return zoneProperties(getZone(zoneId));
  },
};

// ── Garage doors (garageDoors.js) ───────────────────────────────────────────

function asset(assetId) {
  return { '@type': 'asset', value: { assetId } };
}

// Amazon's garage door template: ModeController "GarageDoor.Position",
// Position.Up = open, Position.Down = closed.
const DOOR_CAPABILITY = {
  instance: DOOR_INSTANCE,
  capabilityResources: { friendlyNames: [asset('Alexa.Setting.Mode')] },
  configuration: {
    ordered: false,
    supportedModes: [
      { value: DOOR_MODE.open, modeResources: { friendlyNames: [asset('Alexa.Value.Open'), { '@type': 'text', value: { text: 'Open', locale: 'en-US' } }] } },
      { value: DOOR_MODE.closed, modeResources: { friendlyNames: [asset('Alexa.Value.Close'), { '@type': 'text', value: { text: 'Closed', locale: 'en-US' } }] } },
    ],
  },
  semantics: {
    actionMappings: [
      { '@type': 'ActionsToDirective', actions: ['Alexa.Actions.Close', 'Alexa.Actions.Lower'], directive: { name: 'SetMode', payload: { mode: DOOR_MODE.closed } } },
      { '@type': 'ActionsToDirective', actions: ['Alexa.Actions.Open', 'Alexa.Actions.Raise'], directive: { name: 'SetMode', payload: { mode: DOOR_MODE.open } } },
    ],
    stateMappings: [
      { '@type': 'StatesToValue', states: ['Alexa.States.Closed'], value: DOOR_MODE.closed },
      { '@type': 'StatesToValue', states: ['Alexa.States.Open'], value: DOOR_MODE.open },
    ],
  },
};

function doorProperties(position) {
  if (!position) return [connectivity(false)];
  return [property('Alexa.ModeController', 'mode', DOOR_MODE[position], { instance: DOOR_INSTANCE }), connectivity()];
}

const DOOR_ERRORS = { NO_SUCH_DOOR: 'NO_SUCH_ENDPOINT', BUSY: 'ENDPOINT_BUSY', UNKNOWN_POSITION: 'ENDPOINT_UNREACHABLE' };

const doors = {
  async discover() {
    return garageDoors.getDoors().map(d => endpoint(
      `garage:${d.id}`, d.name, 'Garage door', 'GARAGE_DOOR',
      [capability('Alexa.ModeController', '3', ['mode'], DOOR_CAPABILITY)],
    ));
  },

  async state(doorId) {
    const door = garageDoors.getState().find(d => d.id === doorId);
    if (!door) throw new AlexaError('NO_SUCH_ENDPOINT', `No garage door "${doorId}"`);
    return doorProperties(door.position);
  },

  async handle(doorId, directive) {
    const { namespace, name, instance } = directive.header;
    const mode = directive.payload?.mode;
    const want = Object.keys(DOOR_MODE).find(k => DOOR_MODE[k] === mode);
    if (namespace !== 'Alexa.ModeController' || name !== 'SetMode' || instance !== DOOR_INSTANCE || !want) unsupported(directive);
    try {
      await garageDoors.move(doorId, want, 'Alexa');
    } catch (err) {
      if (DOOR_ERRORS[err.code]) throw new AlexaError(DOOR_ERRORS[err.code], err.message);
      throw err;
    }
    // Reports where it's headed — the reed switch only catches up once it gets there.
    return doorProperties(want);
  },
};

// ── Routing ─────────────────────────────────────────────────────────────────

const KINDS = { plug: plugs, zone: zones, garage: doors };

function unsupported(directive) {
  const { namespace, name } = directive.header;
  throw new AlexaError('INVALID_DIRECTIVE', `${namespace}.${name} isn't supported for ${directive.endpoint?.endpointId}`);
}

// Each kind discovered separately, so SmartThings being down doesn't hide
// the zones and doors.
async function discover(directive) {
  const lists = await Promise.all(Object.entries(KINDS).map(([kind, k]) => k.discover().catch(err => {
    console.error(`[Alexa] Discovery of ${kind}s failed:`, err.message);
    return [];
  })));
  return {
    event: {
      header: header('Alexa.Discovery', 'Discover.Response', directive),
      payload: { endpoints: lists.flat() },
    },
  };
}

async function handle(directive) {
  const { namespace, name } = directive.header;
  try {
    if (namespace === 'Alexa.Discovery' && name === 'Discover') return await discover(directive);
    // Only sent when the skill has the "Send Alexa Events" permission; nothing to keep.
    if (namespace === 'Alexa.Authorization' && name === 'AcceptGrant') {
      return { event: { header: header('Alexa.Authorization', 'AcceptGrant.Response', directive), payload: {} } };
    }

    const endpointId = directive.endpoint?.endpointId || '';
    const split = endpointId.indexOf(':');
    const kind = KINDS[endpointId.slice(0, split)];
    if (split < 0 || !kind) throw new AlexaError('NO_SUCH_ENDPOINT', `Unknown endpoint "${endpointId}"`);
    const id = endpointId.slice(split + 1);

    if (namespace === 'Alexa' && name === 'ReportState') return answer('StateReport', directive, await kind.state(id));
    const properties = await kind.handle(id, directive);
    console.log(`[Alexa] ${namespace}.${name} → ${endpointId}`);
    return answer('Response', directive, properties);
  } catch (err) {
    if (err instanceof AlexaError) {
      console.warn(`[Alexa] ${namespace}.${name} refused: ${err.type} — ${err.message}`);
      return errorResponse(directive, err.type, err.message, err.extra, err.namespace);
    }
    console.error(`[Alexa] ${namespace}.${name} failed:`, err.message);
    return errorResponse(directive, 'INTERNAL_ERROR', err.message);
  }
}

module.exports = { handle, errorResponse };
