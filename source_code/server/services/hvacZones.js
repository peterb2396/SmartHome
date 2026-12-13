/**
 * HVAC zones and the damper board — the hardware constants
 * ─────────────────────────────────────────────────────────────────
 * Its own file so thermostat.js and the stand-alone bench test
 * (scripts/damper-test.js) read the same channels and travel times: a test
 * that drove the wrong relay pair, or timed against a stale stroke length,
 * would prove nothing.
 */

// XL9535/PCA9535-compatible 8-channel board (see i2cRelay.js), address set
// by its A0-A2 jumpers (0x20 = none bridged). Confirmed via i2cdetect.
const DAMPER_BOARD = 0x20;

// tempSensor is fed by that zone's RS485 node (rs485.js writes
// `temp-<zoneId>` once the node is configured on the Console's node
// registry with matching zoneId). openCh/closeCh are DAMPER_BOARD channel
// indexes (0-7) — order matches the physical board's left-to-right wiring.
// fullTravelSeconds is that zone's motor spec for a complete 0→100% sweep
// (60±0.5s nominal); tune per zone here if real motors/manufacturing
// variance calls for it — scripts/damper-test.js measures it. This is a
// hardware constant, not a runtime setting, same as openCh/closeCh.
const ZONES = [
  { id: 'primary-suite', label: 'Primary Suite', tempSensor: 'temp-primary-suite', openCh: 0, closeCh: 1, fullTravelSeconds: 61 },
  { id: 'upstairs',      label: 'Upstairs',       tempSensor: 'temp-upstairs',      openCh: 2, closeCh: 3, fullTravelSeconds: 61 },
  { id: 'downstairs',    label: 'Downstairs',     tempSensor: 'temp-downstairs',    openCh: 4, closeCh: 5, fullTravelSeconds: 61 },
  { id: 'office',        label: 'Office',         tempSensor: 'temp-office',        openCh: 6, closeCh: 7, fullTravelSeconds: 61 },
];

module.exports = { DAMPER_BOARD, ZONES };
