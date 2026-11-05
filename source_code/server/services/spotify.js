/**
 * Spotify Connect Service — one librespot per channel
 * ─────────────────────────────────────────────────────────────────
 * SOFTWARE SCAFFOLD — see sound.js's header for the overall "no zone amp
 * hardware yet" caveat; this file has an additional, separate constraint
 * on top of that worth being explicit about:
 *
 * Spotify does not hand out its real Connect SDK to hobbyists — the only
 * practical way for this app to show up as a Spotify "device" (the way a
 * Sonos or a Roku does) is librespot, the open-source reverse-engineered
 * Connect implementation (the same thing the `raspotify` Debian package
 * wraps). Each Spotify channel (sound.js) runs its OWN librespot process,
 * so each shows up by its channel name as a separate speaker in the
 * Spotify app's device picker. A Spotify ACCOUNT can still only play to one
 * device at a time, full stop — two channels playing at once means two
 * accounts (e.g. Family plan members), each casting to its own channel.
 *
 * What this file does: keep exactly one librespot running per channel
 * (sync(), called by sound.js on every change — started, stopped, and
 * restarted on rename, since librespot's name is fixed at launch), and
 * track which zones each channel feeds. What it does NOT do yet, because no
 * zone amp hardware exists to receive it: physically send each channel's
 * decoded audio to its zones. Every instance plays to the default ALSA
 * device today — routing each one into the right zones' amps is real
 * DSP/hardware work (a multi-channel DAC + per-zone routing) that has to
 * follow the actual hardware choice, not precede it. `routing` below is
 * real state, tracked and exposed correctly — it just doesn't move audio
 * anywhere yet.
 */

const { spawn } = require('child_process');

const LIBRESPOT_BIN = process.env.LIBRESPOT_BIN || 'librespot';
const RESTART_DELAY_MS = 10000; // after an unexpected exit

const instances = new Map(); // channelId -> { name, proc, playing, restartTimer }
let routing = {};            // channelId -> zoneIds tuned to it (sound.js's getChannelRouting())
let binaryMissing = false;   // librespot isn't installed — stop trying until a restart

// Parses librespot's stderr log lines for the handful of events worth
// surfacing — it doesn't expose a structured API of its own, this is the
// standard way projects like raspotify's status scripts read its state.
function handleLogLine(inst, line) {
  if (/Playing/i.test(line)) inst.playing = true;
  if (/Paused|Stopped/i.test(line)) inst.playing = false;
}

function launch(channelId) {
  const inst = instances.get(channelId);
  if (!inst || inst.proc || binaryMissing) return;
  // No --username/--password — deliberately left in librespot's default
  // zeroconf-discoverable mode, so pairing happens from the Spotify app's
  // own device picker (like adding a Sonos), not by storing account
  // credentials in this codebase. librespot derives its device id from
  // the name, and sound.js keeps names unique, so every channel is its own
  // speaker.
  const child = spawn(LIBRESPOT_BIN, ['--name', inst.name, '--bitrate', '160', '--backend', 'alsa'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  inst.proc = child;

  // spawn() does NOT throw synchronously for a missing binary — ENOENT
  // (and any other launch failure) only ever surfaces as an async 'error'
  // event on the child process. An EventEmitter's 'error' event with no
  // listener is treated as an uncaught exception and crashes the whole
  // Node process — this listener is what stops a missing/misconfigured
  // librespot from taking the entire server down with it.
  child.on('error', (err) => {
    if (err.code === 'ENOENT') {
      if (!binaryMissing) console.warn(`[Spotify] librespot binary not found (looked for "${LIBRESPOT_BIN}") — is it installed? This is expected before setup. Set LIBRESPOT_BIN if it's not on PATH.`);
      binaryMissing = true;
    } else {
      console.warn(`[Spotify] Failed to start librespot for "${inst.name}":`, err.message);
    }
  });
  child.stdout.on('data', (d) => d.toString().split('\n').forEach(line => handleLogLine(inst, line)));
  child.stderr.on('data', (d) => d.toString().split('\n').forEach(line => handleLogLine(inst, line)));
  child.on('exit', (code) => {
    if (inst.proc !== child) return; // stopped on purpose (removed/renamed) — sync() already moved on
    inst.proc = null;
    inst.playing = false;
    if (binaryMissing) return;
    console.warn(`[Spotify] librespot for "${inst.name}" exited (code ${code}) — restarting in ${RESTART_DELAY_MS / 1000}s.`);
    inst.restartTimer = setTimeout(() => { inst.restartTimer = null; launch(channelId); }, RESTART_DELAY_MS);
  });
  console.log(`[Spotify] librespot starting as Connect device "${inst.name}".`);
}

function stopInstance(channelId) {
  const inst = instances.get(channelId);
  if (!inst) return;
  if (inst.restartTimer) clearTimeout(inst.restartTimer);
  const { proc } = inst;
  inst.proc = null; // before kill(), so its 'exit' handler sees an intentional stop and doesn't schedule a restart
  instances.delete(channelId);
  if (proc) proc.kill();
}

// Reconciles running instances against sound.js's channel list — called
// on every saved change, so it must be cheap when nothing changed.
function sync(channels, channelRouting) {
  routing = channelRouting;
  const wanted = new Map(channels.map(c => [c.id, c.name]));
  for (const [id, inst] of instances) {
    if (wanted.get(id) !== inst.name) stopInstance(id); // removed, or renamed (librespot's name is fixed at launch)
  }
  for (const [id, name] of wanted) {
    if (instances.has(id)) continue;
    instances.set(id, { name, proc: null, playing: false, restartTimer: null });
    launch(id);
  }
}

function getState() {
  return {
    binaryMissing,
    channels: [...instances].map(([id, inst]) => ({
      id,
      name: inst.name,
      running: inst.proc !== null,
      playing: inst.playing,
      zoneIds: routing[id] || [],
    })),
  };
}

function init() {
  const sound = require('./sound'); // lazily — sound.js requires this file too
  sync(sound.getChannels(), sound.getChannelRouting());
}

module.exports = { init, sync, getState };
