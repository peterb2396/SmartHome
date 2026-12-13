/**
 * Garage Doors
 * ─────────────────────────────────────────────────────────────────
 * Opens and closes a garage door the way its wall button does: a short
 * relay pulse across the opener's push-button terminals. One press toggles
 * the door, so a pulse is only sent when the door's position is KNOWN and
 * differs from what's asked — "close" can never open a door. The position
 * comes from a reed switch reported into sensorStore (value "open"/"closed",
 * or 1/0 with 1 = open); a door without a fresh reading isn't moved from
 * here at all. After a pulse the door is left alone for travelSeconds, so a
 * second command can't stop or reverse it mid-travel. Every move sends a
 * push saying what moved it.
 *
 * No hardware yet: a door is added (setDoor()) once its relay and reed
 * switch are wired. Relays are channels on the I2C relay boards
 * (i2cRelay.js); each door's channel is also written into the Console's
 * relay map, and a channel the map already gives to something else is
 * refused. A door wired to an RS485 node instead needs a pulse driver added
 * here.
 *
 * Storage: settings key 'garageDoors' —
 *   [{ id, name, relay: { address, channel }, sensor, pulseMs, travelSeconds }]
 */

const settingsSvc = require('./settings');
const sensors = require('./sensorStore');
const i2cRelay = require('./i2cRelay');
const relayMap = require('./relayMap');
const { sendPush } = require('./mail');

const DEFAULT_PULSE_MS = 500;
const DEFAULT_TRAVEL_SECONDS = 20;
const ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const RELAY_LABEL_PREFIX = 'Garage door — ';

const movingUntil = {}; // id -> ms; memory only

// Errors carry a code the Alexa layer maps to its own error types.
function doorError(code, message) {
  return Object.assign(new Error(message), { code });
}

function getDoors() {
  const stored = settingsSvc.get()?.garageDoors;
  return Array.isArray(stored) ? stored : [];
}

function findDoor(id) {
  const door = getDoors().find(d => d.id === id);
  if (!door) throw doorError('NO_SUCH_DOOR', `No garage door "${id}"`);
  return door;
}

// 'open' | 'closed' | null (no fresh reading)
function position(door) {
  const reading = sensors.get(door.sensor);
  if (!reading || reading.stale) return null;
  const v = String(reading.value).trim().toLowerCase();
  if (v === 'open' || v === '1') return 'open';
  if (v === 'closed' || v === '0') return 'closed';
  return null;
}

function isMoving(id) {
  return Date.now() < (movingUntil[id] || 0);
}

function getState() {
  return getDoors().map(d => ({
    id: d.id,
    name: d.name,
    position: position(d),
    moving: isMoving(d.id),
    relay: d.relay,
    sensor: d.sensor,
  }));
}

function pulse(door) {
  const { address, channel } = door.relay;
  i2cRelay.setChannel(address, channel, true);
  setTimeout(() => i2cRelay.setChannel(address, channel, false), door.pulseMs || DEFAULT_PULSE_MS);
}

// want: 'open' | 'closed'. Resolves { changed } — false when it's already there.
async function move(id, want, source) {
  if (want !== 'open' && want !== 'closed') throw new Error('want must be "open" or "closed"');
  const door = findDoor(id);
  if (isMoving(id)) throw doorError('BUSY', `${door.name} is still moving`);
  const now = position(door);
  if (!now) throw doorError('UNKNOWN_POSITION', `${door.name}'s position is unknown (no fresh "${door.sensor}" reading), so it can't be moved safely`);
  if (now === want) return { changed: false };

  pulse(door);
  movingUntil[id] = Date.now() + (door.travelSeconds || DEFAULT_TRAVEL_SECONDS) * 1000;
  const verb = want === 'open' ? 'Opening' : 'Closing';
  console.log(`[Garage] ${verb} ${door.name} (${source}).`);
  sendPush(`${verb} ${door.name} — asked by ${source}.`, 'Garage Door');
  return { changed: true };
}

function relayKeyTaken(address, channel, exceptLabel) {
  const entry = relayMap.getState().relays.find(r => r.address === address && r.channel === channel);
  return entry && entry.label !== exceptLabel ? entry.label : null;
}

// Adds or replaces a door.
async function setDoor({ id, name, relay, sensor, pulseMs, travelSeconds }) {
  if (typeof id !== 'string' || !ID_RE.test(id)) throw new Error('id must be 1-32 lowercase letters, digits or dashes');
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 40) throw new Error('name is required (40 characters at most)');
  const address = Number(relay?.address);
  const channel = Number(relay?.channel);
  if (!Number.isInteger(address) || address < 0x20 || address > 0x27) throw new Error('relay.address must be an I2C relay board address, 0x20-0x27');
  if (!Number.isInteger(channel) || channel < 0 || channel > 7) throw new Error('relay.channel must be 0-7 (CH1-CH8)');
  if (typeof sensor !== 'string' || !sensor.trim()) throw new Error('sensor is required — the reed switch reading that says open/closed');
  const pulseLen = pulseMs == null ? DEFAULT_PULSE_MS : Number(pulseMs);
  const travel = travelSeconds == null ? DEFAULT_TRAVEL_SECONDS : Number(travelSeconds);
  if (!(pulseLen >= 100 && pulseLen <= 2000)) throw new Error('pulseMs must be 100-2000');
  if (!(travel >= 5 && travel <= 120)) throw new Error('travelSeconds must be 5-120');

  const doors = getDoors();
  const before = doors.find(d => d.id === id);
  const label = `${RELAY_LABEL_PREFIX}${name.trim()}`;
  const takenBy = relayKeyTaken(address, channel, before ? `${RELAY_LABEL_PREFIX}${before.name}` : null);
  if (takenBy) throw new Error(`Board 0x${address.toString(16)} CH${channel + 1} is already "${takenBy}" in the relay map`);
  if (doors.some(d => d.id !== id && d.relay.address === address && d.relay.channel === channel)) {
    throw new Error(`Board 0x${address.toString(16)} CH${channel + 1} is already another garage door`);
  }

  const door = { id, name: name.trim(), relay: { address, channel }, sensor: sensor.trim(), pulseMs: pulseLen, travelSeconds: travel };
  await settingsSvc.updateSetting('garageDoors', [...doors.filter(d => d.id !== id), door]);
  if (before && (before.relay.address !== address || before.relay.channel !== channel)) {
    await relayMap.removeRelay(before.relay.address, before.relay.channel);
  }
  await relayMap.upsertRelay({ address, channel, label, notes: `Pulses ${pulseLen} ms like the wall button; position from "${door.sensor}"` });
  return door;
}

async function removeDoor(id) {
  const door = findDoor(id);
  await settingsSvc.updateSetting('garageDoors', getDoors().filter(d => d.id !== id));
  await relayMap.removeRelay(door.relay.address, door.relay.channel);
  delete movingUntil[id];
}

module.exports = { getDoors, getState, move, setDoor, removeDoor };
