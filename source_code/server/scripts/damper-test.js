#!/usr/bin/env node
/**
 * Damper bench test
 * ─────────────────────────────────────────────────────────────────
 * Run a zone damper through every kind of move the server will ever give
 * it, on the bench, before it goes into the duct: direction, full-stroke
 * timing both ways, partial positions, repeatability from either side, short
 * balancing pulses, and holding with the power off. It stops and asks what
 * you saw after each move, then prints a pass/fail summary with the fix for
 * anything that failed.
 *
 * The partial moves go through dampers.js itself — the same arithmetic,
 * end-stop overdrive and never-both-relays rule the server uses — so a pass
 * here means the real thing works, not a copy of it.
 *
 * On the Pi, from source_code/server, as the same user pm2 runs as (not sudo):
 *   pm2 stop server                         the server owns the relay board
 *   node scripts/damper-test.js office      full test, about 10 minutes
 *   node scripts/damper-test.js office --home
 *                                           just drive it shut and record 0 %
 *                                           (use after turning it by hand)
 *   pm2 start server
 *
 * The heat and cooling are off while the server is stopped.
 *
 * When it finishes, the damper is left fully closed and its position (0 %)
 * is written to the server's damper state file, so the server picks up
 * exactly where the test left it. Stopped early (Ctrl+C), the position is
 * saved as unknown instead, and the server re-syncs it against an end stop
 * on its next move.
 *
 * Off the Pi: add --dry-run to rehearse with mock relays at 10x speed. The
 * state file isn't touched.
 */

const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const readline = require('readline');

require('dotenv').config({ path: path.join(__dirname, '..', '.env') });

const args = process.argv.slice(2);
const DRY = args.includes('--dry-run');
const HOME_ONLY = args.includes('--home');
const zoneId = args.find(a => !a.startsWith('--'));

// The server's state file — resolved BEFORE dampers.js is loaded, because
// the test points dampers.js at a scratch file of its own (below) so its
// partial moves can't touch the other zones' saved positions.
const REAL_STATE = process.env.DAMPER_STATE_FILE || path.join(os.homedir(), '.smarthome', 'damper-positions.state');
const SCRATCH_STATE = path.join(os.tmpdir(), `damper-test-${process.pid}.state`);
process.env.DAMPER_STATE_FILE = SCRATCH_STATE;

const { DAMPER_BOARD: BOARD, ZONES } = require('../services/hvacZones');
const i2cRelay = require('../services/i2cRelay');
const dampers = require('../services/dampers');

const SPEED = DRY ? 10 : 1;
const PORT = Number(process.env.PORT || 3001);

// ── Output ──────────────────────────────────────────────────────────────────
// dampers.js and the mock relay driver narrate every move; this script
// narrates them itself, so those lines are dropped while it runs.
const rawLog = console.log.bind(console);
console.log = (...a) => {
  if (typeof a[0] === 'string' && (a[0].startsWith('[Dampers]') || a[0].startsWith('[I2CRelay Mock]'))) return;
  rawLog(...a);
};
const say = (s = '') => rawLog(s);
const bold = s => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const sec = ms => `${(ms / 1000).toFixed(1)} s`;
const deg = pct => Math.round(pct * 0.9);

// ── Input ───────────────────────────────────────────────────────────────────
// Lines are queued, so piped answers (dry runs) aren't lost between prompts.
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const queued = [];
let waiter = null;
let inputClosed = false;
let finished = false;
rl.on('line', line => {
  if (waiter) { const w = waiter; waiter = null; w(line.trim()); } else queued.push(line.trim());
});
rl.on('SIGINT', () => abort('Stopped with Ctrl+C.'));
// Ctrl+D, or piped answers running out while the test still needs one.
rl.on('close', () => { inputClosed = true; if (waiter && !finished) abort('Input closed.'); });
function nextLine() {
  if (queued.length) return Promise.resolve(queued.shift());
  if (inputClosed) { abort('Input closed.'); return new Promise(() => {}); }
  return new Promise(r => { waiter = r; });
}
function flushTypeAhead() { if (!DRY) queued.length = 0; }

async function pressEnter(prompt) {
  flushTypeAhead();
  process.stdout.write(`${prompt} `);
  await nextLine();
}

// choices: { y: 'meaning', n: 'meaning', ... } — an answer is required; Enter
// alone doesn't count as yes, so a missed observation can't pass by default.
async function ask(question, choices = { y: 'yes', n: 'no' }) {
  const keys = Object.keys(choices);
  for (;;) {
    process.stdout.write(`${question} [${keys.join('/')}] `);
    const a = (await nextLine()).toLowerCase().charAt(0);
    if (keys.includes(a)) return a;
    say(`  Type ${keys.map(k => `${k} (${choices[k]})`).join(', ')}.`);
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms / SPEED));

// ── Relays ──────────────────────────────────────────────────────────────────
let zone = null;
let boardReady = false;  // registered: every damper relay is off and ours
let touched = false;     // a relay has run, so the old saved position is void

// dir: 'open' | 'close' | null. The other relay is always released first —
// never both at once, same as dampers.js.
function relay(dir) {
  const on = dir === 'open' ? zone.openCh : dir === 'close' ? zone.closeCh : null;
  for (const ch of [zone.openCh, zone.closeCh]) if (ch !== on) i2cRelay.setChannel(BOARD, ch, false);
  if (on != null) { touched = true; i2cRelay.setChannel(BOARD, on, true); }
}

// ── Saving the result for the server ────────────────────────────────────────
function recordPosition(position) {
  if (DRY) return;
  let data = null;
  try { data = JSON.parse(fs.readFileSync(REAL_STATE, 'utf8')); } catch { /* none yet */ }
  if (!data || data.version !== 1) data = { version: 1, savedAt: 0, clean: true, zones: {} };
  data.zones = data.zones || {};
  data.zones[zone.id] = { position, moving: null };
  data.savedAt = Date.now();
  fs.mkdirSync(path.dirname(REAL_STATE), { recursive: true });
  fs.writeFileSync(`${REAL_STATE}.tmp`, JSON.stringify(data));
  fs.renameSync(`${REAL_STATE}.tmp`, REAL_STATE);
}

function cleanup() {
  try { fs.unlinkSync(SCRATCH_STATE); } catch { /* never created */ }
}

function abort(why) {
  if (finished) return;
  finished = true;
  if (boardReady) relay(null);
  if (touched) {
    try { recordPosition(null); } catch (e) { say(`Couldn't update ${REAL_STATE}: ${e.message}`); }
  }
  cleanup();
  say(`\n\n${why}${boardReady ? ` Both ${zone.label} damper relays are off.` : ''}`);
  if (touched && !DRY) say('Its position is saved as unknown: the server will run it against an end stop on its next move.');
  process.exit(130);
}
process.on('uncaughtException', e => { say(`\n${e.stack || e.message}`); abort('Crashed.'); });
// An SSH session dropping mid-move sends SIGHUP: without this the process
// would die with a relay still on.
for (const sig of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(sig, () => abort(`Got ${sig}.`));

// ── Results ─────────────────────────────────────────────────────────────────
const results = [];
function result(label, ok, detail = '', fix = '') { results.push({ label, ok, detail, fix }); }

// ── Moves ───────────────────────────────────────────────────────────────────
// Runs one relay for a fixed time, with a live counter.
async function runFor(dir, ms) {
  const t0 = Date.now();
  relay(dir);
  const timer = setInterval(() => {
    process.stdout.write(`\r  ${dir === 'open' ? 'OPEN ' : 'CLOSE'} relay on  ${sec((Date.now() - t0) * SPEED)} of ${sec(ms)}   `);
  }, 200);
  await sleep(ms);
  clearInterval(timer);
  relay(null);
  process.stdout.write(`\r  ${dir === 'open' ? 'OPEN ' : 'CLOSE'} relay on  ${sec(ms)} of ${sec(ms)} — off\n`);
}

// Runs one relay until Enter (or the cap), then a few seconds more to make
// sure it's seated on the end stop. Returns ms to the Enter, or null if the
// cap was reached first.
async function runUntilEnter(dir, capMs) {
  const SEAT_MS = 3000;
  const IGNORE_MS = 2000; // a double-tapped Enter from the previous prompt
  flushTypeAhead();
  const t0 = Date.now();
  relay(dir);
  const label = dir === 'open' ? 'OPEN ' : 'CLOSE';
  const timer = setInterval(() => {
    process.stdout.write(`\r  ${label} relay on  ${sec((Date.now() - t0) * SPEED)}  — press Enter the moment it stops   `);
  }, 100);

  let stoppedAt = null;
  const capped = sleep(capMs).then(() => 'cap');
  for (;;) {
    const got = await Promise.race([nextLine().then(() => 'enter'), capped]);
    if (got === 'cap') break;
    const at = (Date.now() - t0) * SPEED;
    if (!DRY && at < IGNORE_MS) continue;
    stoppedAt = at;
    break;
  }
  clearInterval(timer);
  if (waiter) waiter = null; // stop listening if the cap won
  if (stoppedAt != null) {
    say(`  Stopped at ${bold(sec(stoppedAt))}. Holding ${SEAT_MS / 1000} s more to seat it on the stop…`);
    await sleep(SEAT_MS);
  } else {
    say(`\n  No Enter after ${sec(capMs)} — stopping it.`);
  }
  relay(null);
  return stoppedAt;
}

// One move through dampers.js — exactly what the server would send.
async function goTo(target) {
  const from = dampers.position(zone.id);
  if (!dampers.drive(zone, target)) { say(`  Already at ${from} %.`); return; }
  const dir = dampers.moving(zone.id);
  while (dampers.moving(zone.id)) {
    const p = dampers.position(zone.id);
    process.stdout.write(`\r  ${dir} ${from} % → ${target} %   now ≈ ${p.toFixed(1)} %   `);
    await new Promise(r => setTimeout(r, 100));
  }
  const overdrive = target === 0 || target === 100 ? ' (ran a few seconds past the end on purpose, to seat it on the stop)' : '';
  process.stdout.write(`\r  ${dir} ${from} % → ${target} %   done${overdrive}\n`);
}

// ── Steps ───────────────────────────────────────────────────────────────────
async function preflight() {
  zone = ZONES.find(z => z.id === zoneId) || null;
  if (!zone) {
    say(`Usage: node scripts/damper-test.js <zone> [--home] [--dry-run]\nZones: ${ZONES.map(z => z.id).join(', ')}`);
    process.exit(2);
  }
  if (!DRY) {
    if (!fs.existsSync('/dev/i2c-1')) {
      say('No /dev/i2c-1 — run this on the Pi (or add --dry-run to rehearse).');
      process.exit(2);
    }
    if (!fs.existsSync(REAL_STATE)) {
      say(`No damper state file at ${REAL_STATE}. The server writes one every time it starts, so this probably isn't the user pm2 runs it as. ` +
        'Run the test as that user (with sudo only if pm2 itself runs as root).');
      process.exit(2);
    }
    const serverUp = await new Promise(resolve => {
      const s = net.connect(PORT, '127.0.0.1');
      s.once('connect', () => { s.destroy(); resolve(true); });
      s.once('error', () => resolve(false));
    });
    if (serverUp) {
      say(`The server is running (port ${PORT}). It drives this relay board every 30 s and would fight the test.\nStop it first:  pm2 stop server`);
      process.exit(2);
    }
  }

  i2cRelay.init();
  if (!DRY) {
    const before = i2cRelay.readBoard(BOARD);
    if (!before) {
      say(`Couldn't read the damper relay board at 0x${BOARD.toString(16)}. Check its I2C wiring (i2cdetect -y 1 should list 20).`);
      process.exit(1);
    }
    const on = before.configured ? before.channels.map((v, i) => (v ? `CH${i + 1}` : null)).filter(Boolean) : [];
    if (on.length) {
      say(`Relays already on at 0x${BOARD.toString(16)}: ${on.join(', ')}. Something is still driving the damper board — is the server stopped (pm2 stop server)?`);
      process.exit(1);
    }
  }
  i2cRelay.registerBoard(BOARD); // every damper relay off, pins set as outputs
  boardReady = true;
}

async function homeClosed() {
  const ms = Math.round(zone.fullTravelSeconds * 1000 * 1.1);
  say(bold('\nStep 1 — Drive it shut'));
  say(`The CLOSE relay (CH${zone.closeCh + 1}) runs for ${sec(ms)}, a full stroke plus 10 %, wherever it starts.`);
  say('Watch:');
  say(`  • CH${zone.closeCh + 1}'s LED lights. CH${zone.openCh + 1} stays dark.`);
  say('  • The blade turns toward CLOSED at a slow, steady speed (about 1.5° a second) and stops at the closed end.');
  say('  • No clicking, grinding, or stalling partway. (If it starts out closed already, it won\'t move at all. That\'s fine.)');
  await pressEnter('\nPress Enter to start.');
  await runFor('close', ms);

  const where = await ask('Is the blade fully closed now?', { y: 'closed', o: 'it went fully OPEN', n: 'somewhere else / didn\'t move' });
  if (where === 'o') {
    result('Direction', false, 'CLOSE drove it open',
      'OPEN and CLOSE are swapped. Swap the two wires on the actuator\'s OPEN and CLOSE terminals (or the two relay NO wires), then run the test again.');
    return false;
  }
  if (where === 'n') {
    result('Reaches the closed stop', false, 'didn\'t reach it',
      `If CH${zone.closeCh + 1}'s LED lit but nothing moved: with the relay on, the actuator's COM-to-CLOSE should read about 24–28 VAC. ` +
      '0 V means the relay\'s COM isn\'t fed from R, or the wire is on NC instead of NO, or the actuator\'s COM isn\'t on the transformer\'s C. ' +
      `If the LED didn't light, the relay board isn't switching that channel. Rerun with --home to check again.`);
    return false;
  }
  return true;
}

async function timedStrokes() {
  const cap = Math.round(zone.fullTravelSeconds * 1000 * 1.5);

  say(bold('\nStep 2 — Full open, timed'));
  say(`The OPEN relay (CH${zone.openCh + 1}) runs until you press Enter. Rated stroke: about 60 s. Configured: ${zone.fullTravelSeconds} s.`);
  say('Watch the pointer on the actuator rather than the blade edge: it\'s easier to see the exact moment it stops.');
  say('Also watch: it moves the other way from Step 1, at the same steady speed.');
  await pressEnter('\nPress Enter to start, then again the moment it stops.');
  const openMs = await runUntilEnter('open', cap);
  const fullyOpen = await ask('Fully open: blade parallel to the airflow (edge-on, looking down the duct)?');
  const smoothOpen = await ask('Smooth the whole way (no clicks, hesitation, or speed change)?');

  say(bold('\nStep 3 — Full close, timed'));
  say('Same again, closing.');
  await pressEnter('\nPress Enter to start, then again the moment it stops.');
  const closeMs = await runUntilEnter('close', cap);
  const fullyClosed = await ask('Fully closed, as tight as this damper is built to shut?');
  const smoothClose = await ask('Smooth the whole way?');

  const alignFix = 'The actuator\'s 90° stroke doesn\'t line up with the blade. Run with --home so it sits at the closed stop, loosen the shaft clamp, ' +
    'turn the blade fully closed by hand, tighten the clamp, and run the full test again.';
  result('Fully open at the open stop', fullyOpen === 'y', '', alignFix);
  result('Fully closed at the closed stop', fullyClosed === 'y', '', alignFix);
  result('Smooth travel', smoothOpen === 'y' && smoothClose === 'y',
    smoothOpen !== 'y' && smoothClose !== 'y' ? 'rough both ways' : smoothOpen !== 'y' ? 'rough opening' : smoothClose !== 'y' ? 'rough closing' : '',
    'Take the actuator off the shaft and turn the blade by hand: it should turn freely (a bent blade or a shaft rubbing its collar will catch). ' +
    'If the bare actuator still stutters, the actuator is the problem.');

  if (openMs == null || closeMs == null) {
    result('Stroke time', false, `no stop seen within ${sec(cap)}`,
      'It either kept moving past 1.5x the rated stroke (wrong actuator setting or a slipping clamp) or you missed the stop. Run the test again.');
    return zone.fullTravelSeconds;
  }

  const avgS = (openMs + closeMs) / 2000;
  const diffS = Math.abs(openMs - closeMs) / 1000;
  const offS = avgS - zone.fullTravelSeconds;
  result('Open vs close time', diffS <= 3, `${sec(openMs)} open, ${sec(closeMs)} close`,
    'One direction is working harder: usually drag on the blade, or the shaft not centred in the actuator\'s clamp.');
  const okStroke = Math.abs(offS) <= 2;
  result('Configured stroke time', okStroke,
    `measured ≈ ${avgS.toFixed(1)} s, configured ${zone.fullTravelSeconds} s`,
    `Set fullTravelSeconds: ${Math.round(avgS)} for ${zone.id} in services/hvacZones.js.`);

  // Partial moves are timed off the stroke length. If the configured one is
  // clearly wrong, test with the measured one; the summary says to update it.
  if (Math.abs(offS) / zone.fullTravelSeconds > 0.05) {
    say(`\nMeasured stroke ≈ ${avgS.toFixed(1)} s is more than 5 % off the configured ${zone.fullTravelSeconds} s.`);
    const use = await ask('Time the partial moves with the measured or the configured stroke?', { m: 'measured', c: 'configured' });
    if (use === 'm') return Math.round(avgS * 10) / 10;
  }
  return zone.fullTravelSeconds;
}

async function partials(strokeS) {
  // Hand dampers.js a scratch file that says "this one is at 0 %" (it just
  // closed on its stop), then let it do every move from here.
  fs.writeFileSync(SCRATCH_STATE, JSON.stringify({
    version: 1, savedAt: Date.now(), clean: true, zones: { [zone.id]: { position: 0, moving: null } },
  }));
  if (DRY) {
    const t0 = Date.now();
    dampers._test.setClock({ now: () => t0 + (Date.now() - t0) * SPEED, later: (fn, ms) => setTimeout(fn, ms / SPEED) });
  }
  zone = { ...zone, fullTravelSeconds: strokeS };
  dampers.init([zone], BOARD);

  say(bold('\nStep 4 — Partial positions'));
  say(`From here every move is the server's own move logic, timed off a ${strokeS} s stroke.`);
  say(`Angles are from closed: 25 % ≈ ${deg(25)}°, 50 % ≈ ${deg(50)}°, 75 % ≈ ${deg(75)}°.`);
  say('If the actuator has a scale, read the pointer. If not, put a strip of tape on the housing beside the pointer to mark on.');

  const checks = [];
  await pressEnter('\nPress Enter to open to 25 %.');
  await goTo(25);
  checks.push(await ask(`About a quarter open (≈ ${deg(25)}°)?`));

  await pressEnter('Press Enter to open to 50 %.');
  await goTo(50);
  checks.push(await ask(`Half open (≈ ${deg(50)}°)?`));
  say('  Pencil a mark at the pointer now. It\'s the reference for the next three checks.');

  await pressEnter('Press Enter to open to 75 %.');
  await goTo(75);
  checks.push(await ask(`About three-quarters open (≈ ${deg(75)}°)?`));
  result('25 / 50 / 75 % positions', checks.every(c => c === 'y'), checks.map((c, i) => `${[25, 50, 75][i]} % ${c === 'y' ? 'ok' : 'off'}`).join(', '),
    'All off the same way (all short or all long) means the stroke time is wrong: see "Configured stroke time". ' +
    'Off by different amounts means the clamp is slipping on the shaft: tighten it.');

  say(bold('\nStep 5 — Repeatability'));
  say('Back to 50 % from above. Gears have a little slack, so a degree or two off your mark is normal when coming from the other side.');
  await pressEnter('Press Enter to close to 50 %.');
  await goTo(50);
  const fromAbove = await ask('On your mark, within a degree or two?');

  say('\nNow all the way shut. The server always runs a few seconds past 0 % or 100 % to re-zero against the stop, so it will stall briefly at the end. That\'s deliberate.');
  await pressEnter('Press Enter to close to 0 %.');
  await goTo(0);
  const reclosed = await ask('Fully closed again?');

  say('\nAnd 50 % again, in one move straight from closed.');
  await pressEnter('Press Enter to open to 50 %.');
  await goTo(50);
  const fromBelow = await ask('On your mark?');
  result('Repeats the same 50 %', fromAbove === 'y' && fromBelow === 'y' && reclosed === 'y',
    `from above ${fromAbove === 'y' ? 'ok' : 'off'}, from closed ${fromBelow === 'y' ? 'ok' : 'off'}, re-closed ${reclosed === 'y' ? 'ok' : 'no'}`,
    'Landing in a different place each time means the clamp is slipping on the shaft, or the blade binds partway. Tighten the clamp, check the blade turns freely, and rerun.');

  say(bold('\nStep 6 — Small steps'));
  say(`Balancing makes small moves. Four 5 % steps (${sec(strokeS * 50)} each) take it from 50 % to 70 % (≈ ${deg(70)}°).`);
  await pressEnter('Press Enter to start.');
  for (const t of [55, 60, 65, 70]) {
    await goTo(t);
    await sleep(1500);
  }
  const steps = await ask(`Did every step visibly move it, ending a bit short of 75 % (≈ ${deg(70)}°)?`);
  result('Short pulses move it', steps === 'y', '',
    'Short pulses get lost: some actuators need a moment of power before the motor turns. The smallest move the server sends is 3 % (~1.8 s), ' +
    'so fine balance settings would undershoot. Tell Claude what you saw. The fix is raising MIN_MOVE_PCT in dampers.js.');

  say(bold('\nStep 7 — Holds with the power off'));
  say('Both relays are off now. Gently try to turn the blade by hand. It should hold firm. Don\'t force it, and don\'t touch the manual-release button.');
  const holds = await ask('Did it hold?');
  result('Holds its position unpowered', holds === 'y', '',
    'Check the manual-release button isn\'t latched in. If it still turns, the gear train slips, and moving air would push a part-open blade around. ' +
    'Replace the actuator before it goes in.');

  say(bold('\nStep 8 — Park it shut for installing'));
  await pressEnter('Press Enter to close to 0 %.');
  await goTo(0);
  const parked = await ask('Fully closed?');
  return parked === 'y' ? 0 : null;
}

function summary(finalPos) {
  say(bold(`\n── ${zone.label} damper — summary ${'─'.repeat(30)}`));
  for (const r of results) {
    const mark = r.ok ? 'PASS' : 'FAIL';
    say(`  ${mark}  ${r.label}${r.detail ? ` — ${r.detail}` : ''}`);
  }
  const fails = results.filter(r => !r.ok);
  if (fails.length) {
    say(bold('\nTo fix:'));
    for (const r of fails) say(`  • ${r.label}: ${r.fix}`);
  }
  say('');
  if (DRY) say('Dry run: the server\'s state file wasn\'t touched.');
  else if (finalPos === 0) say(`Saved for the server: ${zone.label} damper at 0 % (closed) in ${REAL_STATE}.`);
  else say(`Saved for the server: ${zone.label} damper position unknown. It will run against an end stop on its next move.`);
  if (!fails.length && finalPos === 0) {
    say('\nAll good. Slide it into the duct without turning the blade or pressing the release button, then:  pm2 start server');
  } else {
    say('\nWhen you\'re done:  pm2 start server');
  }
}

async function main() {
  await preflight();
  say(bold(`${zone.label} damper bench test${DRY ? ' (DRY RUN: mock relays, 10x speed)' : ''}`));
  say(`  Relay board 0x${BOARD.toString(16)}: CH${zone.openCh + 1} = OPEN, CH${zone.closeCh + 1} = CLOSE.`);
  say(`  Configured stroke: ${zone.fullTravelSeconds} s for 0 → 100 %.`);
  say('  Ctrl+C stops the motor at any time.');
  if (!HOME_ONLY) {
    say('\nBefore starting:');
    say('  • The actuator\'s clamp is tight on the shaft, and its anti-rotation tab sits in its bracket.');
    say('  • You can see which way the blade sits. Most shafts have a slot or flat on the end that lines up with the blade.');
    say('  • Don\'t press the manual-release button during the test: it frees the gears and the position is lost.');
    say('  • Heating and cooling stay off until the server is started again (about 10 minutes).');
  }

  if (!await homeClosed()) {
    summary(null); recordPosition(null); finished = true; cleanup(); rl.close(); return;
  }
  result('Direction and wiring', true, 'CLOSE closes it');
  if (HOME_ONLY) {
    recordPosition(0);
    finished = true; cleanup(); rl.close();
    say(DRY ? '\nDry run: state file not touched.' : `\nSaved for the server: ${zone.label} damper at 0 % (closed).`);
    return;
  }

  const strokeS = await timedStrokes();
  const finalPos = await partials(strokeS);
  relay(null);
  recordPosition(finalPos);
  finished = true;
  cleanup();
  summary(finalPos);
  rl.close();
}

main().catch(e => { say(e.stack || e.message); abort('Crashed.'); });
