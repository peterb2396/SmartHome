/**
 * Laundry Service — dryer lint-trap reminder
 * ─────────────────────────────────────────────────────────────────
 * Counts finished dryer loads off SmartThings (the same Samsung dryer
 * whose "finished" notification already reaches your phone). Once
 * `lintThreshold` loads (10 by default, editable on the Maintenance page)
 * have finished since the lint trap was last emptied, the laundry room's
 * RS485 node (rs485-nodes/rs485_node, ROLE_LAUNDRY) blinks its red light — only
 * while the laundry room door is open, so it isn't blinking at an empty,
 * closed room. Pressing the node's reset button after emptying the trap
 * zeroes the count (and the node blinks green).
 *
 * The count lives here, not on the node: the Pi already holds the
 * SmartThings tokens (smartthings.js) and persistent storage. The node is
 * plain I/O — door, button, two lights — and keeps its last-known "due"
 * state if the Pi goes quiet.
 *
 * ── Counting a load ────────────────────────────────────────────────
 * The dryer's status is polled every DRYER_POLL_MS; a move from running or
 * paused to idle is one finished load (a cancelled cycle counts too — it
 * still put lint in the trap). The last-seen phase is persisted, so a
 * cycle that ends while the server is restarting is still counted on the
 * first poll after it comes back. The dryer is found automatically (the
 * first SmartThings device with a dryer operating-state capability) unless
 * DRYER_DEVICE_ID is set.
 *
 * ── The node ───────────────────────────────────────────────────────
 * Registers itself: rs485.js calls onLaundryAnnounce() for an ANNOUNCE from
 * the laundry_room build, and this configures it as kind 'laundry' —
 * plugging it in is the whole setup. pollAll() sends getNodePush() every
 * cycle and passes the reply to handleNodeState(); see rs485.js's header
 * for the wire format.
 *
 * Storage: settings blob key 'laundry' — { lintThreshold, dryerCompletions,
 * lastDryerPhase, lastCompletionAt, lastResetAt }.
 */

const { Mutex } = require('async-mutex');
const settingsSvc = require('./settings');
const smartthings = require('./smartthings');

const LINT_THRESHOLD_DEFAULT = 10;
const LINT_THRESHOLD_MAX = 100;
const DRYER_POLL_MS = 60 * 1000; // a dryer cycle runs 30-90 min — once a minute can't miss one
const DRYER_DEVICE_ID = process.env.DRYER_DEVICE_ID || null;
const DRYER_CAPABILITIES = ['samsungce.dryerOperatingState', 'dryerOperatingState'];
const NODE_NAME = 'Laundry';
const NODE_ONLINE_MS = 30 * 1000; // no reply in this long -> shown as offline on the Maintenance page
const ANNOUNCE_COOLDOWN_MS = 4000; // the node answers every DISCOVER (5s) until it hears its ASSIGN — act on each one at most once

function getSettings() {
  const stored = settingsSvc.get()?.laundry || {};
  return {
    lintThreshold: stored.lintThreshold ?? LINT_THRESHOLD_DEFAULT,
    dryerCompletions: stored.dryerCompletions ?? 0,
    lastDryerPhase: stored.lastDryerPhase ?? null,
    lastCompletionAt: stored.lastCompletionAt ?? null,
    lastResetAt: stored.lastResetAt ?? null,
  };
}

// Every write is read-modify-write on the same blob — serialized so a load
// finishing at the same moment as a reset can't resurrect the old count.
const writeMutex = new Mutex();
function update(patchFn) {
  return writeMutex.runExclusive(async () => {
    const next = { ...getSettings(), ...patchFn(getSettings()) };
    await settingsSvc.updateSetting('laundry', next);
    return next;
  });
}

function isLintDue(s = getSettings()) {
  return s.dryerCompletions >= s.lintThreshold;
}

async function resetCount(source) {
  const before = getSettings().dryerCompletions;
  await update(() => ({ dryerCompletions: 0, lastResetAt: new Date().toISOString() }));
  console.log(`[Laundry] Lint trap reset (${source}) — count was ${before}.`);
}

async function setThreshold(value) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > LINT_THRESHOLD_MAX) throw new Error(`lintThreshold must be a whole number from 1 to ${LINT_THRESHOLD_MAX}`);
  await update(() => ({ lintThreshold: n }));
}

// ── Dryer ──────────────────────────────────────────────────────────
// 'running' | 'paused' | 'idle', or null for anything unrecognized — an
// unknown value is ignored rather than read as idle, which would count a
// load in the middle of a cycle. Samsung's own capability first (it's what
// the Lights page already reads), the standard SmartThings one as a
// fallback.
function dryerPhase(status) {
  const main = status?.components?.main;
  const samsung = main?.['samsungce.dryerOperatingState']?.operatingState?.value;
  if (samsung) {
    if (samsung === 'running') return 'running';
    if (samsung === 'paused' || samsung === 'pause') return 'paused';
    if (samsung === 'ready' || samsung === 'finished') return 'idle';
    return null;
  }
  const machine = main?.dryerOperatingState?.machineState?.value;
  if (machine === 'run') return 'running';
  if (machine === 'pause') return 'paused';
  if (machine === 'stop') return 'idle';
  return null;
}

let dryerId = DRYER_DEVICE_ID;
let dryerMissingWarned = false;
let dryerPollFailing = false;

async function findDryerId() {
  if (dryerId) return dryerId;
  const [dryer] = await smartthings.listDevicesWithCapability(DRYER_CAPABILITIES);
  if (!dryer) return null;
  dryerId = dryer.deviceId;
  console.log(`[Laundry] Counting loads from dryer "${dryer.label || dryer.name}" (${dryerId}).`);
  return dryerId;
}

async function pollDryer() {
  try {
    const id = await findDryerId();
    if (!id) {
      if (!dryerMissingWarned) {
        dryerMissingWarned = true;
        console.warn(`[Laundry] No SmartThings device with ${DRYER_CAPABILITIES.join(' or ')} — set DRYER_DEVICE_ID to count dryer loads.`);
      }
      return;
    }
    const phase = dryerPhase(await smartthings.getDeviceStatus(id));
    if (dryerPollFailing) console.log('[Laundry] Dryer status is reachable again.');
    dryerPollFailing = false;
    if (!phase || phase === getSettings().lastDryerPhase) return;

    const prev = getSettings().lastDryerPhase;
    const finished = phase === 'idle' && (prev === 'running' || prev === 'paused');
    const next = await update(s => finished
      ? { lastDryerPhase: phase, dryerCompletions: s.dryerCompletions + 1, lastCompletionAt: new Date().toISOString() }
      : { lastDryerPhase: phase });
    if (finished) {
      console.log(`[Laundry] Dryer finished — ${next.dryerCompletions} load(s) since the lint trap was emptied (light comes on at ${next.lintThreshold}).`);
    }
  } catch (err) {
    if (!dryerPollFailing) console.warn('[Laundry] Dryer status poll failed:', err.message);
    dryerPollFailing = true;
    if (!DRYER_DEVICE_ID) dryerId = null; // re-discover next time, in case the device was re-added
  }
}

// ── Node ───────────────────────────────────────────────────────────
// True from the reply that first shows resetPending (once the count is
// zeroed) until a reply shows the node dropped its latch.
let resetAck = false;
let nodeDoorOpen = null;
let nodeLastSeenAt = 0;

function getNodePush() {
  return { lintDue: isLintDue(), resetAck };
}

async function handleNodeState({ doorOpen, resetPending }) {
  nodeDoorOpen = doorOpen;
  nodeLastSeenAt = Date.now();
  if (!resetPending) { resetAck = false; return; }
  if (resetAck) return; // already reset for this press — waiting for the node to see the ack
  await resetCount('button');
  resetAck = true;
}

const announceHandledAt = new Map(); // uniqueId -> ms
async function onLaundryAnnounce(uniqueId) {
  const now = Date.now();
  if (now - (announceHandledAt.get(uniqueId) || 0) < ANNOUNCE_COOLDOWN_MS) return;
  announceHandledAt.set(uniqueId, now);

  // Lazily required — nodeRegistry requires rs485, which is what calls this.
  const nodeRegistry = require('./nodeRegistry');
  try {
    const existing = nodeRegistry.getState().configured.find(n => n.uniqueId === uniqueId);
    if (!existing) {
      const node = await nodeRegistry.configureNode(uniqueId, { name: NODE_NAME, kind: 'laundry' });
      console.log(`[Laundry] New laundry node ${uniqueId} registered as "${node.name}" at bus address ${node.busAddress}.`);
      return;
    }
    // Configured already — rs485.js's reclaimAddress() re-sends its address.
    // A board that last ran the sensor role is still registered as that;
    // convert it (configureNode() keeps its existing address).
    if (existing.kind !== 'laundry') {
      await nodeRegistry.configureNode(uniqueId, { name: NODE_NAME, kind: 'laundry' });
      console.log(`[Laundry] Node ${uniqueId} (was "${existing.name}", kind ${existing.kind}) now runs laundry firmware — re-registered as "${NODE_NAME}".`);
    }
  } catch (err) {
    console.warn(`[Laundry] Couldn't register laundry node ${uniqueId}:`, err.message);
  }
}

// ── Public ─────────────────────────────────────────────────────────
function getState() {
  const s = getSettings();
  const online = nodeLastSeenAt > 0 && Date.now() - nodeLastSeenAt < NODE_ONLINE_MS;
  return {
    lintThreshold: s.lintThreshold,
    dryerCompletions: s.dryerCompletions,
    lintDue: isLintDue(s),
    lastCompletionAt: s.lastCompletionAt,
    lastResetAt: s.lastResetAt,
    dryerFound: !!dryerId,
    node: { online, doorOpen: online ? nodeDoorOpen : null },
  };
}

let dryerPollTimer = null;
function init() {
  const tick = async () => {
    await pollDryer();
    dryerPollTimer = setTimeout(tick, DRYER_POLL_MS);
  };
  tick();
  console.log('[Laundry] Service initialized.');
}

module.exports = { init, getState, setThreshold, resetCount, getNodePush, handleNodeState, onLaundryAnnounce };
