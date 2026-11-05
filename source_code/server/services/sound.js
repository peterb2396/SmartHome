/**
 * Sound Service
 * ─────────────────────────────────────────────────────────────────
 * Each zone's physical audio hardware (a "zoneAudio" RS485 node — see
 * rs485.js's protocol header) has 2 audio inputs wired in and 3 priority
 * TIERS, LOCAL hardware-level switching:
 *   0 (lowest)  Spotify       — the shared Pi line-out, present only if
 *                               this zone is tuned to a Spotify channel
 *   1           Override1     — a LOCAL input, e.g. that room's TV audio
 *                               out, wired straight into the zone box
 *   2 (highest) Announcement  — the SAME shared Pi line-out as Spotify,
 *                               just flagged as top-priority for this zone
 *                               right now (announcementActive) — there's
 *                               no second physical "alarm" wire; targeting
 *                               specific zones is just which zones have
 *                               that flag set, see setAnnouncementTargets()
 *
 * The zone hardware itself decides which input is actually audible, by
 * locally detecting signal presence on the local override1 input and by
 * reading the spotifyEnabled ("tuned to a channel")/announcementActive
 * flags this server pushes
 * down each poll — the same "must keep working with zero WiFi/server
 * dependency" requirement the HVAC dial protocol was built around applies
 * to override1 here too: turning a TV on has to instantly win over
 * Spotify with no round-trip to this server. This service and the RS485
 * link to each zone are NOT in the override1-vs-Spotify decision path at
 * all — announcements are the one exception, since "which zones" is
 * inherently a server-side decision, not something a zone box can sense
 * locally. Their job:
 *   - tell each zone which Spotify channel (if any) is its lowest-priority
 *     input right now (setZoneChannel() below — the web/dial channel pick
 *     is strictly a Spotify choice, never touches override1; the TV in a
 *     room always works whether or not anyone's ever opened this app)
 *   - tell each zone whether IT is a current announcement target
 *     (setAnnouncementTargets() below — not yet wired to actually playing
 *     announcement audio on the Pi's output; that's a separate future
 *     piece, this is just the per-zone targeting plumbing for it)
 *   - receive back which input the hardware is CURRENTLY actually playing
 *     (reportActiveSource(), called by rs485.js after each poll reply),
 *     purely for display on the web app / dial — read-only from here,
 *     never commanded
 *
 * No volume anywhere in here, by design: the zone hardware passes both
 * inputs straight through at line level, so loudness is set at the source
 * — the Spotify app for music, a TV's own remote for the TV.
 *
 * activeSource is therefore live hardware-observed state, not a user
 * preference — kept in an in-memory Map like lutron.js's deviceState, not
 * in the persisted settings blob (spotifyEnabled IS a user preference and
 * goes through the normal settings-blob pattern below, same as
 * boiler.js/thermostat.js). announcementTargets is also in-memory only
 * (not a saved preference — an announcement is inherently transient).
 *
 * Zone ids are audio-zone-specific, deliberately NOT shared with
 * thermostat.js's 4 air-handler zones — audio zoning follows room-by-room
 * speaker wiring, HVAC zoning follows ductwork, and this house's actual
 * rooms don't line up 1:1 with its duct zones. A dial node that controls
 * both needs a thermostat zoneId AND a sound-zone id — see
 * nodeRegistry.js's `soundZoneId` field.
 *
 * ── Spotify channels ─────────────────────────────────────────────────
 * A channel is one Spotify Connect speaker — its own librespot instance
 * (spotify.js), visible by name in the Spotify app's device picker. Each
 * zone is tuned to one channel or none, from the web app's zone cards or
 * a wall dial's Spotify Channel screen (one code path: setZoneChannel()).
 * Channels are added/renamed/removed freely; removing one leaves its zones
 * on none. Ids are small integers (1-255) because the dial carries them in
 * single bytes, and a channel keeps its id for life, so a dial's pick can
 * never land on a different channel after someone edits the list. Every
 * change to the list bumps channelListVersion, which is how the dials
 * notice they need a fresh copy (rs485.js's pushDialChannels()).
 *
 * Each channel is its own stream — but Spotify lets one ACCOUNT play to one
 * device at a time, so two channels playing at once means two accounts
 * (e.g. Family plan members) each casting to their own channel.
 *
 * ── Locations ────────────────────────────────────────────────────────
 * Every zone belongs to exactly one of 3 physical locations (see LOCATIONS
 * below) — purely a grouping/UX concept, no protocol meaning.
 * setLocationChannel() tunes every zone in one at once ("Downstairs: Party
 * channel"); a location whose zones disagree reads as mixed.
 */

const settingsSvc = require('./settings');

// Matches the wire values rs485.js's ZONE_AUDIO_STATE parsing uses —
// keep in sync with that file's ACTIVE_SOURCE map.
const ACTIVE_SOURCE_NAME = { 0: 'off', 1: 'spotify', 2: 'override1', 3: 'override2' };

const LOCATIONS = [
  { id: 'downstairs', label: 'Downstairs' },
  { id: 'upstairs',   label: 'Upstairs' },
  { id: 'outside',    label: 'Outside' },
];
const LOCATION_IDS = new Set(LOCATIONS.map(l => l.id));

// Declared grouped by location on purpose — every place this iterates
// ZONES in order (getState(), etc.) gives an already-location-sorted list
// for free, not just the explicit per-location grouping the frontend does.
const ZONES = [
  // Downstairs
  { id: 'lounge',           label: 'Lounge',           location: 'downstairs' },
  { id: 'office',           label: 'Office',           location: 'downstairs' },
  { id: 'kitchen',          label: 'Kitchen',          location: 'downstairs' },
  { id: 'great-room',       label: 'Great Room',       location: 'downstairs' },
  // Upstairs
  { id: 'primary-bedroom',  label: 'Primary Bedroom',  location: 'upstairs' },
  { id: 'primary-bathroom', label: 'Primary Bathroom', location: 'upstairs' },
  { id: 'foyer',            label: 'Foyer',            location: 'upstairs' },
  { id: 'bedroom-1',        label: 'Bedroom 1',        location: 'upstairs' },
  { id: 'bedroom-2',        label: 'Bedroom 2',        location: 'upstairs' },
  { id: 'hall-bathroom',    label: 'Hall Bathroom',    location: 'upstairs' },
  // Outside
  { id: 'pavillion',        label: 'Pavillion',        location: 'outside' },
  { id: 'stardeck',         label: 'Stardeck',         location: 'outside' },
  { id: 'driveway',         label: 'Driveway',         location: 'outside' },
];
const ZONE_IDS = new Set(ZONES.map(z => z.id));

// The dial's per-node channel cache (DialBridge.h) is sized for this many,
// with names up to this long — printable ASCII only, since that's what its
// display font draws.
const MAX_CHANNELS = 32;
const MAX_CHANNEL_NAME_LEN = 24;
// What the first channel is called when channels are first set up —
// matches the single device name spotify.js used before channels existed.
const FIRST_CHANNEL_NAME = process.env.SPOTIFY_DEVICE_NAME || 'SmartHome';

const DEFAULT_SETTINGS = {
  channels: [],
  nextChannelId: 1,
  channelListVersion: 1,
  zones: Object.fromEntries(ZONES.map(z => [z.id, { channelId: null }])),
};

// Live, hardware-reported — never persisted, never user-set directly.
// zoneId -> 'off'|'spotify'|'override1'|'override2'. Absent (not yet
// reported, e.g. no zoneAudio node configured for that zone) reads as
// 'off' via getState() below rather than throwing.
const activeSourceByZone = new Map();

// Which zones are current announcement targets — transient, in-memory
// only, see this file's header. Set of zoneId.
const announcementTargets = new Set();

function getSettings() {
  const stored = settingsSvc.get()?.sound;
  if (!stored) return DEFAULT_SETTINGS;
  const channels = Array.isArray(stored.channels) ? stored.channels : [];
  const channelIds = new Set(channels.map(c => c.id));
  return {
    channels,
    nextChannelId: stored.nextChannelId ?? 1,
    channelListVersion: stored.channelListVersion ?? 1,
    // Only channelId is carried over — older fields (volumePercent,
    // spotifyEnabled) drop off on the next save, and a channel that's since
    // been removed reads as none.
    zones: Object.fromEntries(ZONES.map(z => {
      const channelId = stored.zones?.[z.id]?.channelId;
      return [z.id, { channelId: channelIds.has(channelId) ? channelId : null }];
    })),
  };
}

// Every change lands here, so spotify.js (one librespot per channel, and
// which zones each one feeds) can never drift from what's saved. Lazily
// required — spotify.js reads channels back out of this file.
async function saveSettings(next) {
  await settingsSvc.updateSetting('sound', next);
  require('./spotify').sync(getChannels(), getChannelRouting());
}

function getState() {
  const settings = getSettings();
  const nameById = new Map(settings.channels.map(c => [c.id, c.name]));
  return {
    zones: ZONES.map(zone => {
      const { channelId } = settings.zones[zone.id];
      return {
        id: zone.id,
        label: zone.label,
        location: zone.location,
        channelId,
        channelName: nameById.get(channelId) ?? null,
        activeSource: activeSourceByZone.get(zone.id) || 'off',
      };
    }),
    channels: settings.channels.map(c => ({
      id: c.id,
      name: c.name,
      zoneIds: ZONES.filter(z => settings.zones[z.id].channelId === c.id).map(z => z.id),
    })),
    channelListVersion: settings.channelListVersion,
    limits: { maxChannels: MAX_CHANNELS, maxChannelNameLen: MAX_CHANNEL_NAME_LEN },
    locations: getLocations(settings),
  };
}

// channelId per location — what every zone in it is tuned to, or mixed
// when they disagree (channelId is then null).
function getLocations(settings = getSettings()) {
  return LOCATIONS.map(loc => {
    const zoneIds = ZONES.filter(z => z.location === loc.id).map(z => z.id);
    const ids = new Set(zoneIds.map(id => settings.zones[id].channelId));
    const mixed = ids.size > 1;
    return { id: loc.id, label: loc.label, zoneIds, channelId: mixed ? null : [...ids][0] ?? null, mixed };
  });
}

function getChannels() {
  return getSettings().channels.map(c => ({ id: c.id, name: c.name }));
}

function getChannelListVersion() {
  return getSettings().channelListVersion;
}

// channelId -> zoneIds tuned to it — what spotify.js routes each stream to.
function getChannelRouting(settings = getSettings()) {
  const routing = {};
  for (const c of settings.channels) routing[c.id] = [];
  for (const z of ZONES) {
    const { channelId } = settings.zones[z.id];
    if (channelId != null) routing[channelId].push(z.id);
  }
  return routing;
}

function assertChannel(settings, channelId) {
  if (channelId != null && !settings.channels.some(c => c.id === channelId)) throw new Error(`Unknown Spotify channel ${channelId}`);
}

function cleanChannelName(settings, name, exceptId = null) {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed) throw new Error('Channel name is required');
  if (trimmed.length > MAX_CHANNEL_NAME_LEN) throw new Error(`Channel names can be at most ${MAX_CHANNEL_NAME_LEN} characters`);
  if (!/^[\x20-\x7E]+$/.test(trimmed)) throw new Error('Channel names can only use plain letters, numbers, spaces and punctuation (the dial can\'t draw anything else)');
  if (settings.channels.some(c => c.id !== exceptId && c.name.toLowerCase() === trimmed.toLowerCase())) {
    throw new Error(`There's already a channel called "${trimmed}"`);
  }
  return trimmed;
}

function nextVersion(v) {
  return v >= 255 ? 1 : v + 1; // 1-255 — the dials carry it in one byte, 0 meaning "nothing cached"
}

// A zone's Spotify channel, or null for none — strictly a Spotify choice,
// see this file's header. Called from the web API and from a dial's Spotify
// Channel screen (see rs485.js's pollAllDials()).
async function setZoneChannel(zoneId, channelId) {
  const settings = getSettings();
  if (!ZONE_IDS.has(zoneId)) throw new Error(`Unknown sound zone ${zoneId}`);
  assertChannel(settings, channelId);
  await saveSettings({ ...settings, zones: { ...settings.zones, [zoneId]: { channelId: channelId ?? null } } });
  return getState();
}

// Dial firmware before Spotify channels only knew "zone on/off" (tapEvent
// 3): off -> the first channel, on -> none.
async function toggleZoneSpotify(zoneId) {
  const settings = getSettings();
  if (!ZONE_IDS.has(zoneId)) throw new Error(`Unknown sound zone ${zoneId}`);
  const current = settings.zones[zoneId].channelId;
  return setZoneChannel(zoneId, current != null ? null : settings.channels[0]?.id ?? null);
}

// Every zone in one location at once — one atomic settings write, same
// reasoning as settings.js's updateSettings() comment (multiple sequential
// writes for what's logically one change is how the SmartThings token pair
// got corrupted earlier — not repeating that here).
async function setLocationChannel(locationId, channelId) {
  if (!LOCATION_IDS.has(locationId)) throw new Error(`Unknown location ${locationId}`);
  const settings = getSettings();
  assertChannel(settings, channelId);
  const nextZones = { ...settings.zones };
  for (const zone of ZONES) {
    if (zone.location === locationId) nextZones[zone.id] = { channelId: channelId ?? null };
  }
  await saveSettings({ ...settings, zones: nextZones });
  return getState();
}

async function addChannel(name) {
  const settings = getSettings();
  if (settings.channels.length >= MAX_CHANNELS) throw new Error(`Up to ${MAX_CHANNELS} channels`);
  const cleanName = cleanChannelName(settings, name);
  // Ids are never reused while a channel exists; past 255, take the lowest free one.
  const used = new Set(settings.channels.map(c => c.id));
  let id = settings.nextChannelId;
  if (id > 255 || used.has(id)) { id = 1; while (used.has(id)) id++; }
  await saveSettings({
    ...settings,
    channels: [...settings.channels, { id, name: cleanName }],
    nextChannelId: id + 1,
    channelListVersion: nextVersion(settings.channelListVersion),
  });
  return getState();
}

async function renameChannel(channelId, name) {
  const settings = getSettings();
  assertChannel(settings, channelId);
  const cleanName = cleanChannelName(settings, name, channelId);
  await saveSettings({
    ...settings,
    channels: settings.channels.map(c => c.id === channelId ? { ...c, name: cleanName } : c),
    channelListVersion: nextVersion(settings.channelListVersion),
  });
  return getState();
}

// Its zones go to none — getSettings() reads a removed channel's id as none.
async function removeChannel(channelId) {
  const settings = getSettings();
  assertChannel(settings, channelId);
  await saveSettings({
    ...settings,
    channels: settings.channels.filter(c => c.id !== channelId),
    channelListVersion: nextVersion(settings.channelListVersion),
  });
  return getState();
}

// Called by rs485.js after each zoneAudio node's poll reply — pure status
// intake, not a mutation of anything a user configured.
function reportActiveSource(zoneId, sourceByte) {
  if (!ZONE_IDS.has(zoneId)) return;
  activeSourceByZone.set(zoneId, ACTIVE_SOURCE_NAME[sourceByte] || 'off');
}

// Marks which zones should currently treat the shared Pi input as
// top-priority (tier 2) — see this file's header. NOT yet wired to
// anything that actually plays announcement audio on the Pi's own output
// (pausing Spotify, feeding in a message) — that's a separate future
// piece; this is the per-zone targeting half of it, ready for that piece
// to call. `zoneIds` replaces the entire current target set (not
// additive) — an announcement targets a specific set of zones, not a
// running accumulation of every announcement ever started.
function setAnnouncementTargets(zoneIds) {
  announcementTargets.clear();
  for (const id of zoneIds) {
    if (ZONE_IDS.has(id)) announcementTargets.add(id);
  }
}

function clearAnnouncement() {
  announcementTargets.clear();
}

// What rs485.js (and zoneAudioHardware.js) pushes down to a zone's audio
// hardware — see this file's header for why it's only these flags, never a
// commanded source or a volume. spotifyEnabled = tuned to any channel:
// the zone box just switches to its shared input; which channel's audio
// arrives on that input is the Pi side's job (spotify.js).
function getZoneAudioPush(zoneId) {
  const settings = getSettings();
  const zs = settings.zones[zoneId];
  if (!zs) return { spotifyEnabled: false, channelId: null, announcementActive: false };
  return {
    spotifyEnabled: zs.channelId != null,
    channelId: zs.channelId,
    announcementActive: announcementTargets.has(zoneId),
  };
}

// Sets up channels the first time: one channel, named what the single
// Connect device used to be called, with every zone that had Spotify
// enabled tuned to it — so nothing changes for anyone until they add more.
async function init() {
  const stored = settingsSvc.get()?.sound;
  if (!stored || !Array.isArray(stored.channels)) {
    const first = { id: 1, name: FIRST_CHANNEL_NAME };
    await settingsSvc.updateSetting('sound', {
      channels: [first],
      nextChannelId: 2,
      channelListVersion: 1,
      zones: Object.fromEntries(ZONES.map(z => [z.id, { channelId: stored?.zones?.[z.id]?.spotifyEnabled ? first.id : null }])),
    });
    console.log(`[Sound] Spotify channels set up — first channel "${first.name}".`);
  }
  console.log('[Sound] Initialized.');
}

module.exports = {
  init, getState, setZoneChannel, toggleZoneSpotify, setLocationChannel, addChannel, renameChannel, removeChannel,
  getChannels, getChannelListVersion, getChannelRouting, reportActiveSource,
  setAnnouncementTargets, clearAnnouncement, getZoneAudioPush, ZONES, LOCATIONS,
};
