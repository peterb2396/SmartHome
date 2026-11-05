/**
 * Wall Dial — Elecrow CrowPanel 2.1" ESP32-S3 Rotary Display
 * ─────────────────────────────────────────────────────────────────
 * This board is a pure I2C PERIPHERAL — it carries NO RS485 logic at all
 * and doesn't need to know that bus exists. It's an accessory of a
 * standard mass-produced RS485 sensor node (server/rs485-nodes/
 * rs485_node/src/modules/ClimateSensors.h), exactly like that node's BME680/SCD41 sensors are —
 * connected via the SAME I2C bus, GND, and 5V rail as those sensors, at
 * its own fixed address (DIAL_I2C_ADDR). That RP2040 board is the one
 * that actually speaks RS485 to the Pi; it relays POLL_DIAL pushes to
 * this dial over I2C and relays this dial's reply back — a byte-for-byte
 * proxy (see rs485_node/src/modules/DialBridge.h's bridgeDialPoll()), so the two payload
 * structs below are the ONLY protocol contract this file has with
 * anything else, and they're identical to what used to go over RS485
 * directly. No bus address, no commissioning, no ANNOUNCE/ASSIGN — this
 * board's I2C address is just a fixed constant.
 *
 * PIN NUMBERS, the RGB/ST7701 panel construction, the PCF8574 reset/power
 * sequence, and the touch init below are matched against Elecrow's own
 * confirmed-working example for this exact board (RotaryScreen_2_1.ino,
 * github.com/Elecrow-RD/CrowPanel-2.1inch-HMI-ESP32-Rotary-Display-480-480-
 * IPS-Round-Touch-Knob-Screen) — not guessed.
 *
 * The RP2040 link is NOT a second, isolated I2C bus — a real, hard-won
 * finding, not a guess: this board's other pins already consume nearly
 * every available GPIO (display bus + encoder + backlight + touch/
 * expander I2C + flash/PSRAM), so an earlier revision of this file put
 * the RP2040 link on GPIO 43/44 as its own separate Wire1 slave bus,
 * confirmed on paper but never against this board's actual schematic.
 * The real, physical external I2C header (GND/VCC/SCL/SDA) this board
 * exposes is wired to SDA=38/SCL=39 — the EXACT SAME pins as Wire0 below
 * (touch + PCF8574), confirmed against real hardware, not assumed. It was
 * never an isolated link; it's a tap directly onto this board's own
 * already-mastered internal I2C bus. Wiring the RP2040 onto it as a
 * SECOND active master (the original design) caused a real two-master
 * collision — see rs485_node/src/modules/DialBridge.h's header for the full real-hardware
 * evidence that pinned this down (fresh replacement hardware reproduced
 * it, a powered-off short check found nothing, and unplugging the dial
 * alone immediately restored the RP2040's own separate SCD41 sensor,
 * proving the dial's mere presence, not its address, was corrupting the
 * whole shared bus). Fixed by keeping this board the sole master of its
 * own bus (as it always had to be) and making the RP2040 the I2C SLAVE
 * instead, on its own separate, non-shared i2c1 peripheral — see
 * pollRp2040() below.
 *
 * ── Faults/maintenance — deliberately non-blocking ─────────────────
 * A small ambient badge (see drawStatusBadge()) appears on the Clock and
 * Thermostat screens whenever faultCount or maintenanceDueCount is
 * nonzero — glanceable, never a popup/modal, never gates input. The menu
 * has 3 items (Home, Spotify Channel, Thermostat) under normal
 * conditions — Spotify Channel opens a list of every channel by name plus
 * None, and picking one tunes this dial's sound zone to it (see
 * showChannelsScreen()/selectChannelLocked()) —
 * a 4th item ("Status") appears ONLY while faultCount or
 * maintenanceDueCount is nonzero (see statusItemVisible()/
 * menuItemCount()), so there's nothing to check when nothing's wrong.
 * "Home" just re-shows the same idle weather/time screen reachable by
 * waking the dial (SCREEN_CLOCK) — it's a menu entry point to it, not a
 * separate screen.
 * Status shows the counts in detail; faults are read-only there (they
 * clear on their own once the underlying condition resolves — see
 * faults.js), but a "Mark Done" button lets maintenance be cleared right
 * from the dial when something's due (see maintenanceDoneBtnEventCb()) —
 * the one tapEvent this dial sends that's actually acted on server-side
 * outside of the Spotify channel pick. Every existing control (rotate to
 * adjust target, the Spotify Channel screen) works completely unchanged
 * regardless of fault/maintenance state — this dial has no concept of
 * "locked out," by design, per explicit ask: it has to stay usable to
 * adjust a zone even mid-fault.
 *
 * ── Hardware ────────────────────────────────────────────────────────
 *   Elecrow CrowPanel 2.1"-HMI ESP32 Rotary Display (ESP32-S3, 480x480
 *     round IPS, ST7701 RGB panel, CST8xx touch, PCF8574 GPIO expander,
 *     physical knob with press)
 *   No separate transceiver/step-down needed on this board — 5V, GND, and
 *     I2C all come from the paired RP2040 node's existing LM2596 + bus
 *     wiring (see rs485_node/src/modules/DialBridge.h's wiring section for its side of this).
 *     The CrowPanel's own USB-C input can still be used for
 *     flashing/debugging, but isn't the intended power source in the
 *     field.
 *
 * ── Libraries (Arduino Library Manager) ────────────────────────────
 *   GFX Library for Arduino     by moononournation  (Arduino_GFX_Library)
 *   Adafruit CST8XX Library     — capacitive touch
 *   PCF8574 library             by Rob Tillaart (or equivalent)
 *   lvgl (v9.x)                 — this file targets the v9 display/indev
 *                                 registration API (lv_display_t*lv_indev_t*
 *                                 handles, not v8's lv_disp_drv_t structs) —
 *                                 confirmed against an actual installed
 *                                 v9.1.0 during bring-up, not assumed
 *
 * ── Wiring / pins (from Elecrow's wiki — verify before flashing) ────
 *   RGB panel:  DE=40 VSYNC=7 HSYNC=15 PCLK=41 CS=16 SCK=2 SDA=1
 *               R0-R4=46,3,8,18,17   G0-G5=14,13,12,11,10,9
 *               B0-B4=5,45,48,47,21
 *   Touch/expander I2C (Wire0, internal to this board only): SDA=38
 *               SCL=39 (PCF8574 @ 0x21: P0 touch reset, P2 touch IRQ,
 *               P3 LCD power, P4 LCD reset, P5 encoder button)
 *   Encoder:    A=42 B=4 (rotation, quadrature) — press comes via the
 *               PCF8574's P5 above, not a direct GPIO
 *   Backlight:  GPIO 6
 *   RP2040 link: shares this board's OWN internal I2C bus (Wire0, SDA=38
 *               SCL=39 — the SAME two pins as the touch controller/
 *               PCF8574 above) via the external 4-pin GND/VCC/SCL/SDA
 *               header. This board is now the I2C MASTER of that whole
 *               bus (touch, PCF8574, AND the RP2040) — see this file's
 *               header for why. The RP2040 side must NOT be on ITS
 *               sensor I2C bus (i2c0/BME680/SCD41) — it needs its own
 *               separate i2c1 peripheral; see rs485_node/src/modules/DialBridge.h's wiring
 *               section for those pins.
 *
 * ── I2C protocol (must match rs485_node/src/modules/DialBridge.h's DIAL_I2C_ADDR/
 *    DIAL_PUSH_LEN/DIAL_I2C_REPLY_LEN, and rs485.js's POLL_DIAL/DIAL_STATE
 *    — see that file's header for the authoritative spec, and its "SCD41-
 *    on-the-dial-cable relay" section for what's appended after the
 *    original 8-byte reply below) ─────────────────────────────────────
 * Push (RP2040 write, 48B): targetF, currentF, humidity, co2, outdoorF
 * (5x float32) + flags (1B: bit0 callingHeat, bit1 callingCool, bit2
 * safetyActive, bit3 weatherStale, bit4 tuned to a Spotify channel) +
 * hour, minute (1B each) + channelId (1B: this zone's Spotify channel,
 * 0 = none — was volumePercent before zones lost volume), activeSource
 * (1B: 0=off,1=spotify,
 * 2=override1,3=override2) + faultCount, maintenanceDueCount (1B each).
 * activeSource is that zone's own audio hardware's CURRENT
 * hardware-detected input (a separate zoneAudio node) — display-only
 * here; this dial has no say in which input wins. faultCount/
 * maintenanceDueCount are plain counts for an ambient badge — this dial
 * never renders fault/maintenance TEXT, just flags "go check the app."
 * Bytes 27-47 (Clock/weather screen): weekday/month/day (1B each),
 * weatherCategory (1B: 0=clear,1=partlyCloudy,2=cloudy,3=fog,4=drizzle,
 * 5=rain,6=snow,7=thunderstorm,8=clearNight,9=partlyCloudyNight — see rs485.js's astro.js weatherCategory()
 * for the WMO-code mapping this simplifies), rainHour (1B: hour-of-day
 * rain first expected TODAY, 255=none), forecastValidMask (1B: bit0=+3h
 * point present, bit1=+6h, bit2=+9h), then 3x 5B forecast points
 * (+3h/+6h/+9h in order: tempF float32 + weatherCategory 1B) — see
 * rs485.js's POLL_DIAL header for the authoritative byte-by-byte spec.
 * Byte 48 (i2c1-ONLY, past DIAL_PUSH_LEN, never goes out over RS485):
 * bit0 = the paired RP2040's own PIR saw a motion edge since this board
 * last asked — wakes this dial from idle immediately (see pollRp2040()),
 * never gated by time of day (unlike the foyer light that same PIR also
 * drives server-side). bit1 = the Pi's CMD_CHECK_OTA arrived at the paired
 * RP2040 since this board last asked — set once right after the server
 * (re)starts (see rs485.js's CHECK_OTA header comment), tells this board to
 * run checkForOTA() immediately instead of waiting up to
 * OTA_CHECK_INTERVAL_MS (6h). Exists because this board's own RS485 power
 * feed is isolated from the Pi's — it never power-cycles just because the
 * server did, so without this a fresh firmware upload could sit unnoticed
 * for hours after a restart. bit2 = the RP2040 can send the Spotify
 * channel block below — a level, not a pulse.
 *
 * ── Spotify channel list (i2c1 only — see DialBridge.h's header) ────
 * Once bit2 above is set, this board asks for one channel name per
 * exchange: reply byte 21 = the index it wants (CHANNEL_BLOCK_NO_NAME when
 * it's up to date), and the push grows to DIAL_I2C_PUSH_LEN_CHANNELS:
 * bytes 49-77 = [CHANNEL_BLOCK_MAGIC][listVersion][count][index]
 * [channelId][name 24B]. Without bit2 (older node firmware) it sends the
 * plain 21-byte reply and reads the plain 49 bytes — the two sides must
 * always agree on the length, see DialBridge.h for the IRQ hang a mismatch
 * would cause on the RP2040.
 *
 * Reply (RP2040 read, 8B): mode (1B: 0=thermostat, 1=sound — always 0
 * since the Music Volume screen was removed, so this dial never reports a
 * volume change) + newTargetF (float32) + changed (1B) + tapEvent (1B) +
 * picked channel id (1B — with tapEvent 6, else 0; was newVolumePercent).
 * newTargetF is always this board's own locally-tracked
 * ABSOLUTE value (never a delta) — the push carries the current value
 * down every cycle specifically so a dropped exchange can't cause drift;
 * this board just keeps incrementing its local copy from encoder turns
 * and reports where it currently sits.
 * tapEvent: 0=none, 1=wake, 2=menuSelect, 4=returnToMenu (tapped/pressed
 * on Thermostat or Status — purely local navigation, never acted on
 * server-side). 6=selectChannel — the Spotify Channel screen's pick, the
 * channel id in byte 7 (0 = none); strictly a Spotify choice, it never
 * touches override inputs. (3 = the old Spotify on/off toggle — no longer
 * sent.) 5=markMaintenanceDone — the Status
 * screen's "Mark Done" button (only shown while maintenanceDueCount > 0);
 * acted on server-side regardless of mode, see rs485.js's pollAllDials().
 */

#include <Wire.h>
#include <Arduino_GFX_Library.h>
#include <Adafruit_CST8XX.h>
#include <PCF8574.h>
#include <lvgl.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <Update.h>
// Only needed on a build where the SCD41 is soldered to this board's own
// I2C bus (shares the wire pair with the RP2040 link) instead of being
// wired to the RP2040's own I2C0 — see rs485_node/src/modules/DialBridge.h's header ("SCD41-
// on-the-dial-cable relay") for the real hardware reason this exists.
#include <SparkFun_SCD4x_Arduino_Library.h>

// ── Remote firmware update (WiFi/HTTP, NOT the RS485 protocol the RP2040
// nodes use) ─────────────────────────────────────────────────────────
// This board has no RS485/I2C path back to the Pi at all — it's a pure
// I2C peripheral of its paired RP2040 node (see this file's header), so
// it can't be pushed to the way the rs485_node boards are.
// It DOES have real WiFi hardware on-chip (every ESP32-S3 does, this
// isn't board-variant-dependent), so it pulls its own updates instead —
// see checkForOTA() below.
//
// Real credentials live in secrets.h, NOT here — that file is gitignored
// (source_code/server/rs485-nodes/secrets.h) so the real WiFi password
// never enters git history. See secrets.h.example for the template; copy
// it to secrets.h alongside wherever you actually compile this .ino from
// (a plain copy-paste of just this file won't carry secrets.h with it).
#include "secrets.h"
const char* WIFI_SSID = WIFI_SSID_SECRET;
const char* WIFI_PASSWORD = WIFI_PASSWORD_SECRET;
const char* OTA_SERVER_HOST = "server.153home.online"; // same host the rest of this app already uses — reachable from the LAN, no need to know the Pi's local IP
// Bump this alongside uploading a NEW file named dial-<version>.bin via
// the Console's firmware panel — see server/services/firmwareUpdate.js's
// getLatestDialFirmware() for the exact naming convention this is
// compared against.
const char* FIRMWARE_VERSION = "1.3.0";
const unsigned long OTA_CHECK_INTERVAL_MS = 6UL * 60 * 60 * 1000; // every 6 hours
const unsigned long OTA_FIRST_CHECK_DELAY_MS = 30000; // wait until well after boot — see checkForOTA()'s comment on why this blocks loop()
const unsigned long WIFI_CONNECT_TIMEOUT_MS = 8000; // don't hang indefinitely if WiFi's unavailable

// ── Config — confirm against real hardware during bring-up ─────────────
// RGB panel bus pins (Elecrow wiki — see header note on confidence)
const int TFT_DE = 40, TFT_VSYNC = 7, TFT_HSYNC = 15, TFT_PCLK = 41;
const int TFT_CS = 16, TFT_SCK = 2, TFT_SDA = 1;
const int TFT_R0 = 46, TFT_R1 = 3, TFT_R2 = 8, TFT_R3 = 18, TFT_R4 = 17;
const int TFT_G0 = 14, TFT_G1 = 13, TFT_G2 = 12, TFT_G3 = 11, TFT_G4 = 10, TFT_G5 = 9;
const int TFT_B0 = 5, TFT_B1 = 45, TFT_B2 = 48, TFT_B3 = 47, TFT_B4 = 21;
const int BACKLIGHT_PIN = 6;
// Dimmed, not off, at night — per explicit ask (2026-09-29): the dial's
// OWN screen waking up bright/white was the actual complaint (NOT the
// foyer light, a real mid-conversation correction after an earlier wrong
// guess — see gpio.js's git history for the revert). Still fully usable
// if someone deliberately wakes it for a real reason at 2am, just not a
// blast of full brightness in a dark room. 22:00-06:00, driven by
// state.hour (relayed from the Pi's own clock every push — this board has
// no clock of its own before its first real push arrives) — same window,
// same "no explicit end time given, 6am is an inferred cutoff" caveat as
// every other time-of-day default in this codebase. UNVERIFIED against
// real hardware: analogWrite() PWM dimming on this pin assumes an
// ESP32 Arduino core recent enough to support it directly (3.0+) — if
// your installed core is older, this needs the classic ledcAttach()/
// ledcWrite() API instead; confirm the backlight actually dims (not just
// stays full-on or goes dark) during bring-up.
const int BACKLIGHT_FULL = 255;
const int BACKLIGHT_NIGHT = 40;
const int NIGHT_START_HOUR = 22;
const int NIGHT_END_HOUR = 6;

const int I2C_SDA_PIN = 38, I2C_SCL_PIN = 39; // Wire0 — internal only (touch + PCF8574)
const uint8_t PCF8574_ADDR = 0x21;
const uint8_t TOUCH_I2C_ADDR = 0x15; // per Elecrow's own example: "often but not always 0x15!" — confirm if touch doesn't respond
const uint8_t PCF_TOUCH_RESET = 0, PCF_TOUCH_IRQ = 2, PCF_LCD_POWER = 3, PCF_LCD_RESET = 4, PCF_ENCODER_BTN = 5;

const int ENCODER_PIN_A = 42;
const int ENCODER_PIN_B = 4;

// The RP2040's own I2C slave address on its separate i2c1 peripheral —
// see this file's header on why this board is now the master of this
// link, over the SAME Wire (I2C_SDA_PIN/I2C_SCL_PIN above) already used
// for touch/PCF8574, not a second bus.
const uint8_t DIAL_I2C_ADDR = 0x42; // MUST match rs485_node/src/modules/DialBridge.h's DIAL_I2C_ADDR
const uint8_t DIAL_PUSH_LEN = 48;   // MUST match rs485.js's POLL_DIAL payload size
// One extra byte beyond DIAL_PUSH_LEN, i2c1-ONLY (never goes out over
// RS485) — bit0 set means the paired RP2040's own PIR (see its HAS_PIR)
// saw a motion edge since this board last asked. Read in pollRp2040()
// below and used to wake this dial the instant it arrives (~20ms, this
// link's own poll rate) — completely independent of, and much faster
// than, the Pi's 10s POLL_DIAL cadence, and never gated by time of day
// (that gate only applies server-side, to the foyer light this same PIR
// also drives — see rs485.js/gpio.js). Must match rs485_node/src/modules/DialBridge.h's own
// DIAL_I2C_PUSH_LEN exactly.
const uint8_t DIAL_I2C_PUSH_LEN = DIAL_PUSH_LEN + 1;

// The i2c1 exchange with the RP2040 carries more than what goes out over
// RS485 — see rs485_node/src/modules/DialBridge.h's header ("SCD41-on-the-dial-cable relay").
// Bytes 0-7 are the original reply (mode/newTargetF/changed/tapEvent/
// newVolumePercent, matching rs485.js's DIAL_STATE payload exactly — the
// RP2040 forwards just this slice on unchanged); bytes 8-20 are new:
// sensorValid (1B) + tempF/humidity/co2 (float32 each). Must match
// rs485_node/src/modules/DialBridge.h's own DIAL_I2C_REPLY_LEN and onDialI2CReceive() byte
// layout exactly.
const uint8_t DIAL_I2C_REPLY_LEN = 21;

// The Spotify channel list extension — see this file's header. Must match
// rs485_node/src/modules/DialBridge.h's constants of the same names exactly.
const uint8_t DIAL_I2C_REPLY_LEN_CHANNELS = DIAL_I2C_REPLY_LEN + 1; // byte 21: requested index
const uint8_t CHANNEL_BLOCK_NOT_WANTED = 0xFE;   // byte 21: send the plain 49-byte push
const uint8_t CHANNEL_BLOCK_NO_NAME = 0xFF;      // byte 21: block wanted, no particular name
const uint8_t CHANNEL_BLOCK_MAGIC = 0xC7;
const uint8_t DIAL_MAX_CHANNELS = 32;
const uint8_t DIAL_CHANNEL_NAME_LEN = 24;
const uint8_t DIAL_I2C_PUSH_LEN_CHANNELS = DIAL_I2C_PUSH_LEN + 5 + DIAL_CHANNEL_NAME_LEN;
const uint8_t PUSH_FLAG_CHANNELS_SUPPORTED = 0x04; // push byte 48 bit2

// SCD41 — only actually read on a build where it's soldered to this
// board's own bus (see the include above). Fixed I2C address, same chip
// the RP2040 side would otherwise talk to directly.
SCD4x scd41;
const unsigned long SCD41_READ_INTERVAL_MS = 2000; // mirrors rs485_node/src/modules/ClimateSensors.h's own SENSOR_READ_INTERVAL_MS — the chip only produces a new reading every ~5s regardless of how often this asks
unsigned long lastScd41ReadAttempt = 0;
unsigned long lastGoodScd41AtMs = 0; // millis() at the last successful readMeasurement() — see readScd41()'s timeout comment
bool scd41Ready = false;      // found at setup() — never changes after
bool scd41ValueOk = false;    // latest reading actually valid — see readScd41()
float scd41TempF = 0, scd41Humidity = 0, scd41Co2 = 0;
// Same real bug as rs485_node/src/modules/ClimateSensors.h's local-SCD41 path (2026-10-18): a
// getDataReadyStatus() that quietly stops returning true — chip going
// bad, not necessarily a clean comms failure — is indistinguishable from
// "just not ready yet" through this API, and readScd41() below used to
// leave scd41ValueOk stuck at whatever it last was forever in that case.
// Relayed to the paired RP2040 every cycle regardless (replyBuffer[8]
// below), which re-sent a frozen reading under a fresh timestamp forever
// — looked perpetually "fresh" on the server even though the sensor had
// stopped producing anything real. Only a hard power-cycle of the SCD41
// ever cleared it (resets the chip, giving one more real reading before
// going quiet again if it's genuinely failing). SCD41_READ_TIMEOUT_MS
// below is the same fix: no real success in this long, despite having
// had at least one before, means treat it as actually failed.
const unsigned long SCD41_READ_TIMEOUT_MS = 30000;

const unsigned long IDLE_TIMEOUT_MS = 20000; // no interaction -> back to IDLE (screen off)
const unsigned long MENU_TIMEOUT_MS = 8000;  // no interaction on the menu -> back to IDLE

const float TARGET_MIN_F = 60, TARGET_MAX_F = 75; // matches thermostat.js's TARGET_MIN_F/TARGET_MAX_F — the wider 55-85 safety range is decided server-side, the dial just shows SAFETY
const float TARGET_STEP_F = 1.0; // was 0.5 — the displayed number rounds to whole degrees ("%.0f"), so a half-degree step made the arc visibly move twice per one visible number change

// ── Colors — mirrors web/src/styles/tokens.js so the dial's screens read
// as the same product as the website, not a separate one ────────────────
// Light beige / light blue theme, as asked for directly — warm neutral
// background+card+track, cool light blue for the accent/interactive
// color. Semantic colors (HEAT/DANGER/WARNING/SPOTIFY/SUCCESS) untouched
// on purpose — those carry real meaning (red=danger, green=success),
// changing them wasn't part of the ask.
#define COLOR_BG        lv_color_hex(0xF5EFE6) // light beige
#define COLOR_CARD      lv_color_hex(0xFFFBF5) // warm off-white
#define COLOR_TEXT      lv_color_hex(0x3D3833) // warm dark brown-gray, not cool slate
#define COLOR_MUTED     lv_color_hex(0x8A8172)
#define COLOR_ACCENT    lv_color_hex(0x5B9BD5) // light blue
#define COLOR_HEAT      lv_color_hex(0xFB923C) // calling-heat orange, matches ZoneCard.jsx
#define COLOR_COOL      lv_color_hex(0x60A5FA) // calling-cool blue
#define COLOR_DANGER    lv_color_hex(0xEF4444) // safety override red / fault
#define COLOR_WARNING   lv_color_hex(0xF59E0B) // maintenance due
#define COLOR_SPOTIFY   lv_color_hex(0x1DB954)
#define COLOR_SUCCESS   lv_color_hex(0x10B981)
#define COLOR_TRACK     lv_color_hex(0xE6DCC8) // arc's unfilled background track, warmed to match the beige theme

const uint8_t MODE_THERMOSTAT = 0; // MODE_SOUND (1) is still valid on the wire, but nothing here sends it anymore — see buildReply()

// ── Display/touch/expander global objects — declared here (not down by
// LVGL_DISPLAY_INIT()/LVGL_TOUCH_INIT()) so every function below,
// including checkEncoderButton(), can see them. Arduino's build step
// auto-prototypes functions but NOT global objects, so this one has to be
// in real source order.
//
// Matched against a NEWER copy of Elecrow's own RotaryScreen_2_1.ino (the
// user's local upload, more current than what an earlier GitHub fetch this
// session returned — this repo has genuinely moved under us more than
// once) using Arduino_RGB_Display, which matches the class actually
// present in the installed library. Two real gaps this closed, both of
// which plausibly explain "everything renders correctly per software but
// the physical screen stays black": (1) a separate 3-wire SPI bus IS
// needed to carry the ST7701's one-time register init sequence — an
// earlier revision of this file wrongly passed NULL for it, assuming the
// init rode over the RGB interface itself; TFT_CS/TFT_SCK/TFT_SDA (already
// declared above) are exactly what this bus needs and were sitting unused.
// (2) hsync/vsync polarity is 1, not 0, and a DMA bounce buffer + explicit
// pixel clock are required, not optional defaults.
Arduino_DataBus* panelInitBus = new Arduino_SWSPI(
  GFX_NOT_DEFINED /* DC — ST7701 uses 9-bit SPI, no separate D/C line */,
  TFT_CS, TFT_SCK, TFT_SDA, GFX_NOT_DEFINED /* MISO */
);
// R/B channel args deliberately swapped below (TFT_B* into the r0-r4
// slots, TFT_R* into the b0-b4 slots) — confirmed by an actual on-panel
// test (solid red/green/blue blocks): green rendered correctly, red and
// blue rendered exactly swapped. The MADCTL BGR bit didn't fix this
// because that command governs the SPI/MCU pixel-write path, not the
// continuous DMA'd RGB video interface this board actually streams pixels
// over — swapping the physical channel mapping here is the layer that
// actually controls it for an RGB-interface panel like this one.
Arduino_ESP32RGBPanel* rgbBus = new Arduino_ESP32RGBPanel(
  TFT_DE, TFT_VSYNC, TFT_HSYNC, TFT_PCLK,
  TFT_B0, TFT_B1, TFT_B2, TFT_B3, TFT_B4,
  TFT_G0, TFT_G1, TFT_G2, TFT_G3, TFT_G4, TFT_G5,
  TFT_R0, TFT_R1, TFT_R2, TFT_R3, TFT_R4,
  1 /* hsync_polarity */, 10 /* hsync_front_porch */, 4 /* hsync_pulse_width */, 20 /* hsync_back_porch */,
  1 /* vsync_polarity */, 10 /* vsync_front_porch */, 4 /* vsync_pulse_width */, 20 /* vsync_back_porch */,
  0 /* pclk_active_neg */, 12000000 /* prefer_speed / pixel clock */, false /* useBigEndian */,
  0 /* de_idle_high */, 0 /* pclk_idle_high */,
  480 * 20 /* bounce_buffer_size_px — two internal DMA bounce buffers, 20 lines each */
);
Arduino_RGB_Display* gfx = new Arduino_RGB_Display(
  480 /* width */, 480 /* height */, rgbBus, 0 /* rotation */, true /* auto_flush */,
  panelInitBus, GFX_NOT_DEFINED /* RST — behind PCF8574, see LVGL_DISPLAY_INIT() */,
  st7701_type5_init_operations, sizeof(st7701_type5_init_operations)
);

PCF8574 pcf8574(PCF8574_ADDR);
Adafruit_CST8XX touch;

// LVGL v9 API (confirmed against the actual installed lvgl 9.1.0 headers —
// lv_display_t*/lv_indev_t* opaque handles, not the v8 lv_disp_drv_t/
// lv_indev_drv_t structs this file originally targeted; the whole point of
// this file's original "targets v8.3.x" header note, since v9 changed this
// registration API significantly).
// uint8_t*, not lv_color_t* — in LVGL v9, lv_color_t is a 3-byte RGB888
// struct (confirmed in the installed lv_color.h) used for STYLING calls
// (lv_color_hex() etc.), unrelated to the raw display buffer's actual
// pixel format. The buffer itself needs to match whatever color format
// the display is set to (RGB565, 2B/pixel, set explicitly below) — sizing
// it with sizeof(lv_color_t) would have been wrong by 1 byte/pixel.
static uint8_t* lvBuf1;
lv_display_t* lvDisplay;
lv_indev_t* lvIndev;

// Screen objects — declared here (not down by their show*Screen()
// functions) so onTap()/checkEncoderButton() above can reference them
// directly (Arduino only auto-forward-declares FUNCTIONS, not globals).
lv_obj_t* screenIdle;
lv_obj_t* screenClock;
lv_obj_t* screenMenu;
lv_obj_t* screenThermostat;
lv_obj_t* screenStatus;
lv_obj_t* screenChannels;

// Thermostat widgets — created ONCE (guarded by these starting
// nullptr) and updated in place on every subsequent redraw, unlike every
// other screen's lv_obj_clean()+recreate-from-scratch pattern. Needed
// specifically because these two now carry a draggable arc: destroying
// and recreating that widget mid-gesture (which a full clean+recreate
// would do, since processEncoder() redraws on every encoder tick and a
// touch-drag redraw would happen from inside the arc's own event
// callback) is a real way to corrupt LVGL's internal drag-tracking state,
// not just a style choice.
lv_obj_t* thermostatArc;
lv_obj_t* thermostatTargetLabel;
lv_obj_t* thermostatCurrentLabel;
lv_obj_t* thermostatHumidityLabel;
lv_obj_t* thermostatCo2Label;
lv_obj_t* thermostatModeBadge;
lv_obj_t* thermostatBadgeDot;

// ── Local live state — updated from I2C pushes, and by the encoder
// between pushes; the I2C reply always reports these absolute values ──
struct DialState {
  float targetF = 68, currentF = 0, humidity = 0, co2 = 0, outdoorF = 0;
  bool callingHeat = false, callingCool = false, safetyActive = false, weatherStale = true;
  // Most zones only carry an SCD41 (co2 only, no BME680 — see
  // envSensors.js's header on the server) — `humidity` arrives as a
  // meaningless 0.0 sentinel on those, and this flag is the only way to
  // tell that apart from a real 0%. Defaults false (not true) so a
  // bench-tested dial with no real push yet shows "no sensor" rather than
  // flashing a false "0% RH" danger reading before the first real state
  // ever arrives — the safe direction to be wrong in, same reasoning as
  // weatherStale defaulting true.
  bool humidityAvailable = false;
  uint8_t hour = 0, minute = 0;
  uint8_t activeSource = 0;    // 0=off,1=spotify,2=override1,3=override2 — hardware-detected, read-only here
  uint8_t channelId = 0;       // this zone's Spotify channel, 0 = none — this dial's own optimistic copy, see selectChannelLocked()
  uint8_t faultCount = 0;
  uint8_t maintenanceDueCount = 0;
  // ── Clock/weather screen — see rs485.js's POLL_DIAL header for the exact
  // byte layout this all comes from (bytes 27-47).
  uint8_t weekday = 0; // 0=Sunday..6=Saturday
  uint8_t month = 1, day = 1;
  uint8_t weatherCategory = 2; // see WEATHER_ICON_* constants below
  uint8_t rainHour = 255;      // 255 = no rain expected today
  uint8_t forecastValidMask = 0;
  float forecastTempF[3] = { 0, 0, 0 };       // index 0=+3h, 1=+6h, 2=+9h
  uint8_t forecastCategory[3] = { 2, 2, 2 };
} state;

bool pendingChange = false;   // set when the encoder has moved something since the last push
uint8_t pendingTapEvent = 0;  // 0=none,1=wake,2=menuSelect,4=returnToMenu,5=markMaintenanceDone,6=selectChannel
uint8_t pendingChannelId = 0; // the pick tapEvent 6 carries (reply byte 7)

// The Spotify channel list, copied from the paired RP2040 one name per
// i2c1 exchange — see this file's header and fetchChannelBlock(). Touched
// in pollRp2040()'s critical section and drawn by showChannelsScreen().
struct ChannelList {
  uint8_t version = 0; // 0 = nothing yet
  uint8_t count = 0;
  uint8_t ids[DIAL_MAX_CHANNELS] = {0};
  char names[DIAL_MAX_CHANNELS][DIAL_CHANNEL_NAME_LEN + 1] = {{0}};
};
ChannelList channels, channelsFetching;
bool nodeHasChannels = false; // push byte 48 bit2 — the RP2040's firmware can send the list
bool fetchingChannels = false;
uint8_t fetchIndex = 0;

// Set by pollRp2040() when the paired RP2040 relays a CMD_CHECK_OTA it got
// from the Pi (see that i2c1 bit's own comment there), consumed in loop()
// alongside the normal OTA_CHECK_INTERVAL_MS timer — see loop()'s own
// comment. Declared up here (not down by loop(), which is the ONLY other
// place that touches it) specifically because Arduino auto-forward-
// declares FUNCTIONS but not globals — pollRp2040() is defined earlier in
// this file and sets it, so it has to exist before that point in real
// source order, not just before it's first called.
bool otaCheckRequested = false;

// Real production evidence: after DIAL_SWEEP_GAP_MS (rs485.js) grew from
// 20ms to 120ms, turning the encoder started "glitching, barely moving" —
// a real regression, not a perception thing. applyPush() used to overwrite
// state.targetF/channelId unconditionally on every i2c1
// exchange (every ~20ms, unrelated to the RS485 rate) with whatever the
// server most recently pushed — fine when the full round trip (edit here
// -> reported up to the server on the NEXT RS485 poll -> applied -> the
// confirmed value pushed back down) took ~40ms, since a stale push could
// barely ever land before the confirmed one did. At 120ms/hop that round
// trip could take 200-300ms+, so a STILL-STALE push (reflecting the value
// from before this edit) reliably landed one or more times before the real
// one did, stomping the just-turned value back — that's what "spins but
// barely moves" looks like. lastLocalEditAtMs + the grace check in
// applyPush() below hold off accepting a push's target/channel
// for a window comfortably longer than that round trip; a fresh edit resets
// it, so local input keeps winning for as long as someone's actually
// turning the knob.
//
// DIAL_SWEEP_GAP_MS (rs485.js) tracks POLL_INTERVAL_MS directly — see that
// constant's own comment for the full history: slowed to 10s while
// collisions were a real risk, dropped to 1s once acquireBusLock() made
// collisions structurally impossible, briefly tried 2s (2026-09-28), then
// reverted back to 1s the same day after that change coincided with a
// total node breakdown — see POLL_INTERVAL_MS's own comment on why that's
// a correlation being tested, not confirmed causation. Worst-case round
// trip is close to 2x whatever that value is (wait almost a full cycle to
// report the edit up, then almost another full cycle for the confirmed
// value to come back down) — this constant stays sized comfortably past
// that (roughly 3x, matching this comment's own history of margin), just
// rescaled again for the current cadence. Keep these two in step by hand;
// nothing enforces it automatically across two separate .ino files.
const unsigned long PUSH_OVERRIDE_GRACE_MS = 3000;
unsigned long lastLocalEditAtMs = 0;

// `state`/pendingChange/pendingTapEvent are written from BOTH the main
// loop() (encoder/touch handling) and the I2C slave callbacks (which the
// ESP32 Arduino core runs outside loop()'s own context) — this spinlock
// is the standard ESP32 idiom for a short critical section between the
// two, guarding just the few lines that actually touch shared state, not
// any LVGL/display work.
portMUX_TYPE stateMux = portMUX_INITIALIZER_UNLOCKED;

// ── Screen state machine ────────────────────────────────────────────────
enum Screen { SCREEN_IDLE, SCREEN_CLOCK, SCREEN_MENU, SCREEN_THERMOSTAT, SCREEN_STATUS, SCREEN_CHANNELS };
Screen currentScreen = SCREEN_IDLE;
const int MENU_ITEM_CAPACITY = 4; // Home, Spotify Channel, Thermostat, Status — array size, NOT how many are currently shown
int menuSelection = 0;         // cycled by rotating on SCREEN_MENU
int channelSelection = 0;      // cycled by rotating on SCREEN_CHANNELS — row 0 is None, row i+1 is channels.ids[i]
unsigned long lastInteractionAt = 0;

// Status only ever shows up in the menu while there's something worth
// looking at — under normal conditions the menu is just Home/Spotify Channel/Thermostat.
// Every place that used to treat the menu as a fixed 3 items (rotation
// wraparound, index-to-screen mapping, rendering) now calls this instead —
// see processEncoder(), onTap(), menuItemTapEventCb(), showMenuScreen().
bool statusItemVisible() {
  return state.faultCount > 0 || state.maintenanceDueCount > 0;
}
int menuItemCount() {
  return statusItemVisible() ? 4 : 3;
}
// Shared index->screen mapping for both tap paths (menuItemTapEventCb and
// onTap()'s SCREEN_MENU branch) — the last index (Status) is only ever
// reachable while statusItemVisible() is true, since menuSelection is
// clamped to menuItemCount()-1 everywhere it's set (see showMenuScreen()).
Screen screenForMenuIndex(int index) {
  if (index == 0) return SCREEN_CLOCK;      // Home
  if (index == 1) return SCREEN_CHANNELS;   // Spotify Channel
  if (index == 2) return SCREEN_THERMOSTAT;
  return SCREEN_STATUS;
}

// Rows on the Spotify Channel screen: None, then every channel.
int channelRowCount() {
  return 1 + channels.count;
}
uint8_t channelIdForRow(int row) {
  return (row <= 0 || row > channels.count) ? 0 : channels.ids[row - 1];
}
// The row the zone's current channel is on — where the highlight starts.
int rowForChannelId(uint8_t id) {
  for (int i = 0; i < channels.count; i++) if (channels.ids[i] == id) return i + 1;
  return 0;
}

// A Spotify Channel screen pick (0 = none). Optimistic: shown at once, and
// the server applies it off tapEvent 6 (see applyPush() for how that tap
// gets acked). Caller must hold stateMux.
void selectChannelLocked(uint8_t id) {
  state.channelId = id;
  pendingChannelId = id;
  pendingTapEvent = 6; // selectChannel
  lastLocalEditAtMs = millis();
}

// ── Dial bridge: push in, reply out (this board now MASTERS this link —
// see this file's header) ───────────────────────────────────────────────
// Parses a push straight into `state` — no protocol translation, this is
// the exact same 48B layout that used to arrive over RS485 directly (see
// this file's header for the full byte-by-byte spec).
void applyPush(const uint8_t* p, uint8_t len) {
  if (len < DIAL_PUSH_LEN) return;
  // memcpy, not a pointer cast — `p` isn't guaranteed 4-byte aligned, and
  // dereferencing an unaligned float* is undefined behavior even though
  // Xtensa usually tolerates it in practice.
  memcpy(&state.currentF, p + 4,  4);
  memcpy(&state.humidity, p + 8,  4);
  memcpy(&state.co2,      p + 12, 4);
  memcpy(&state.outdoorF, p + 16, 4);
  uint8_t flags = p[20];
  state.callingHeat    = flags & 0x01;
  state.callingCool    = flags & 0x02;
  state.safetyActive   = flags & 0x04;
  state.weatherStale   = flags & 0x08;
  state.humidityAvailable = flags & 0x20;
  state.hour   = p[21];
  state.minute = p[22];
  state.activeSource = p[24];
  state.faultCount = p[25];
  state.maintenanceDueCount = p[26];

  // Clock/weather screen — see rs485.js's POLL_DIAL header for the byte
  // layout (bytes 27-47). Unconditional, same as everything else above —
  // only targetF/channelId below are grace-gated.
  state.weekday = p[27];
  state.month = p[28];
  state.day = p[29];
  state.weatherCategory = p[30];
  state.rainHour = p[31];
  state.forecastValidMask = p[32];
  for (uint8_t i = 0; i < 3; i++) {
    memcpy(&state.forecastTempF[i], p + 33 + i * 5, 4);
    state.forecastCategory[i] = p[33 + i * 5 + 4];
  }

  // Real production evidence (2026-09-26): once DIAL_SWEEP_GAP_MS grew to
  // match the 10s sensor cadence, dial edits stopped reaching the server
  // at all — turning the knob did nothing on the web app or the relay.
  // Root cause: pendingChange/pendingTapEvent used to be cleared
  // unconditionally in buildReply(), every RP2040_POLL_INTERVAL_MS (20ms,
  // unaffected by the RS485 slowdown — see that constant's own comment).
  // That was harmless when the Pi's own poll ran just as often (~every
  // 20-120ms, it would almost always catch a `changed=1` reply before the
  // next i2c1 exchange cleared it back to 0). At a 10s Pi-side cadence,
  // that one 20ms-wide pulse has roughly a 0.2% chance of still being set
  // whenever the Pi actually asks — meaning it was cleared and gone
  // before the Pi could ever see it, virtually every time. Fixed below:
  // pendingChange/pendingTapEvent are no longer cleared in buildReply() at
  // all — see there — only here, once there's actually been time (or,
  // for the one truly non-idempotent case, real proof) that the Pi has
  // had a chance to see it.
  if (pendingTapEvent == 6 && p[23] == pendingChannelId) {
    // The push carries the zone's channel — once it echoes back this
    // dial's own pick, the server has applied it, so the tap can clear now
    // instead of waiting out the timer below (selectChannel is idempotent,
    // so being seen more than once in between is harmless either way).
    pendingTapEvent = 0;
  }

  // targetF/channelId are the fields a person can change locally (encoder
  // turn, arc drag, the Spotify Channel screen) — see
  // PUSH_OVERRIDE_GRACE_MS's comment for why this guard exists and what it
  // fixes. Authoritative once the grace window's passed (overwrites any
  // optimistic tap-toggle/turn that the server's since confirmed or that
  // genuinely got dropped), but never mid-edit or mid-round-trip.
  if (millis() - lastLocalEditAtMs > PUSH_OVERRIDE_GRACE_MS) {
    memcpy(&state.targetF, p + 0, 4);
    state.channelId = p[23];
    // Same window that allows a push to start overwriting local edits
    // again is also comfortably past due for pendingChange/any other
    // pendingTapEvent to have been relayed to the Pi at least once (its
    // poll cadence, rs485.js's DIAL_SWEEP_GAP_MS, is well under this
    // window) — safe to drop here. Every other tapEvent value is either
    // never acted on server-side at all (wake/menuSelect/returnToMenu —
    // purely local navigation) or idempotent if it somehow gets seen more
    // than once (markMaintenanceDone just re-completes already-done
    // tasks, a no-op; selectChannel re-applies the same pick).
    pendingChange = false;
    pendingTapEvent = 0;
  }
}

// Builds the reply from current state — called right after applyPush()
// inside the same I2C callback, so it's always ready by the time the
// RP2040 follows up with its read (see rs485_node/src/modules/DialBridge.h's bridgeDialPoll(),
// which writes then immediately requests).
uint8_t replyBuffer[DIAL_I2C_REPLY_LEN_CHANNELS];
void buildReply() {
  // Always thermostat — the Music Volume screen was the only MODE_SOUND
  // source. The Spotify toggle (tapEvent 3) is acted on regardless of mode.
  replyBuffer[0] = MODE_THERMOSTAT;
  memcpy(replyBuffer + 1, &state.targetF, 4);
  replyBuffer[5] = pendingChange ? 1 : 0;
  replyBuffer[6] = pendingTapEvent;
  replyBuffer[7] = pendingTapEvent == 6 ? pendingChannelId : 0;
  // NOT cleared here anymore — see applyPush()'s comment. Clearing on
  // every 20ms reply made this pulse invisible to the Pi's now much
  // slower (10s) poll; both are cleared there instead, once the Pi's
  // actually had a real chance to see them.

  // SCD41-on-the-dial-cable relay — see this file's header and
  // rs485_node/src/modules/DialBridge.h's. Whatever readScd41() last actually measured, not
  // necessarily fresh THIS exact call — same "serve latest known value"
  // tolerance every I2C exchange in this whole system already uses.
  replyBuffer[8] = scd41ValueOk ? 0x01 : 0x00;
  memcpy(replyBuffer + 9, &scd41TempF, 4);
  memcpy(replyBuffer + 13, &scd41Humidity, 4);
  memcpy(replyBuffer + 17, &scd41Co2, 4);

  // The channel block request — see this file's header. Only once the
  // RP2040 has said it can send one; pollRp2040() reads the longer push
  // exactly when this asks for it.
  replyBuffer[21] = !nodeHasChannels ? CHANNEL_BLOCK_NOT_WANTED : fetchingChannels ? fetchIndex : CHANNEL_BLOCK_NO_NAME;
}

// One channel block from the RP2040 (push bytes 49+, see this file's
// header). A new list version starts a fresh fetch into channelsFetching,
// one index per exchange; `channels` is only replaced once every name has
// arrived, so the screen never shows a half-updated list. Caller holds
// stateMux.
void fetchChannelBlock(const uint8_t* b) {
  if (b[0] != CHANNEL_BLOCK_MAGIC) return;
  uint8_t version = b[1];
  uint8_t count = b[2] < DIAL_MAX_CHANNELS ? b[2] : DIAL_MAX_CHANNELS;
  uint8_t index = b[3];
  if (version == channels.version) { fetchingChannels = false; return; }
  if (!fetchingChannels || channelsFetching.version != version || channelsFetching.count != count) {
    channelsFetching = ChannelList();
    channelsFetching.version = version;
    channelsFetching.count = count;
    fetchIndex = 0;
    fetchingChannels = true;
  }
  if (index == fetchIndex && index < count) {
    channelsFetching.ids[index] = b[4];
    memcpy(channelsFetching.names[index], b + 5, DIAL_CHANNEL_NAME_LEN);
    channelsFetching.names[index][DIAL_CHANNEL_NAME_LEN] = '\0';
    fetchIndex++;
  }
  if (fetchIndex >= count) {
    channels = channelsFetching;
    fetchingChannels = false;
  }
}

// Called from loop() on its own slow interval (not every pollRp2040()
// tick) — see SCD41_READ_INTERVAL_MS. Mirrors readSensorsOnCore1()'s
// original RP2040-side logic exactly: getDataReadyStatus() is a fast
// status check with no data transfer, only call the real (slower)
// readMeasurement() once it says yes, so "not ready yet" never gets
// miscounted as a failure — see that file's own comment on this same
// pattern for the real incident that motivated it.
void readScd41() {
  if (!scd41Ready) return;
  if (millis() - lastScd41ReadAttempt < SCD41_READ_INTERVAL_MS) return;
  lastScd41ReadAttempt = millis();

  if (!scd41.getDataReadyStatus()) {
    // See SCD41_READ_TIMEOUT_MS's own comment — "not ready yet" is only
    // benign for a few missed cycles. Gated on lastGoodScd41AtMs != 0 so
    // a chip that's never had its first real reading yet (still warming
    // up right after boot) isn't flagged before it's had a fair chance.
    if (lastGoodScd41AtMs != 0 && millis() - lastGoodScd41AtMs > SCD41_READ_TIMEOUT_MS) scd41ValueOk = false;
    return;
  }
  if (!scd41.readMeasurement()) { scd41ValueOk = false; return; }

  scd41Co2 = (float)scd41.getCO2();
  scd41Humidity = scd41.getHumidity();
  scd41TempF = scd41.getTemperature() * 9.0 / 5.0 + 32.0;
  scd41ValueOk = true;
  lastGoodScd41AtMs = millis();
}

// Called from loop() every RP2040_POLL_INTERVAL_MS — this board is now
// the I2C master of this link (see this file's header), so it initiates:
// write our own local reply-equivalent state, then read back whatever the
// RP2040 last had pushed to it over RS485. Same two payloads as before,
// same meaning, just swapped who writes vs. reads — the master always
// writes first and reads second in this library regardless of which side
// logically "pushes."
volatile bool needsRedraw = false;
// Deliberately kept fast and INDEPENDENT of rs485.js's DIAL_SWEEP_GAP_MS
// (now 10s) — this is a private i2c1 link to just the RP2040 in this same
// wall unit, not the shared RS485 bus, so there's no noise/collision cost to
// polling it quickly. This is what actually gives the encoder its instant
// local feel; slowing down the RS485 side didn't need to (and didn't) slow
// this down too.
const unsigned long RP2040_POLL_INTERVAL_MS = 20;
unsigned long lastRp2040PollAt = 0;

void pollRp2040() {
  if (millis() - lastRp2040PollAt < RP2040_POLL_INTERVAL_MS) return;
  lastRp2040PollAt = millis();

  uint8_t replyPayload[DIAL_I2C_REPLY_LEN_CHANNELS];
  portENTER_CRITICAL(&stateMux);
  buildReply();
  memcpy(replyPayload, replyBuffer, DIAL_I2C_REPLY_LEN_CHANNELS);
  portEXIT_CRITICAL(&stateMux);
  // Exactly what this reply asked for — see this file's header on why the
  // two sides must always agree on the push length.
  bool withChannels = replyPayload[21] != CHANNEL_BLOCK_NOT_WANTED;
  uint8_t pushLen = withChannels ? DIAL_I2C_PUSH_LEN_CHANNELS : DIAL_I2C_PUSH_LEN;

  Wire.beginTransmission(DIAL_I2C_ADDR);
  Wire.write(replyPayload, DIAL_I2C_REPLY_LEN_CHANNELS); // older node firmware reads the first 21 and drops byte 21
  if (Wire.endTransmission() != 0) return; // RP2040 not reachable this cycle — try again next tick, same tolerance a dropped exchange always had

  uint8_t got = Wire.requestFrom(DIAL_I2C_ADDR, pushLen);
  if (got < pushLen) { while (Wire.available()) Wire.read(); return; }

  uint8_t pushBuf[DIAL_I2C_PUSH_LEN_CHANNELS];
  for (uint8_t i = 0; i < pushLen; i++) pushBuf[i] = Wire.read();

  portENTER_CRITICAL(&stateMux);
  applyPush(pushBuf, DIAL_PUSH_LEN); // only the first DIAL_PUSH_LEN bytes — see DIAL_I2C_PUSH_LEN's comment
  nodeHasChannels = pushBuf[DIAL_PUSH_LEN] & PUSH_FLAG_CHANNELS_SUPPORTED;
  if (withChannels) fetchChannelBlock(pushBuf + DIAL_I2C_PUSH_LEN);
  // The one extra i2c1-only byte — a PIR trigger on the paired RP2040.
  // Only wakes from IDLE, same as a real tap (onTap()'s own IDLE->CLOCK
  // branch) — if something's already actively being used, motion at the
  // top of the stairs shouldn't yank the screen away from it.
  bool pirWake = pushBuf[DIAL_PUSH_LEN] & 0x01;
  if (pirWake && currentScreen == SCREEN_IDLE) {
    currentScreen = SCREEN_CLOCK;
    pendingTapEvent = 1; // wake — identical to a real tap from idle
    // Real bug caught in testing: every OTHER wake path (onTap(),
    // processEncoder(), the arc callbacks) sets this — missing it here
    // meant checkIdleTimeout() saw a stale lastInteractionAt on the very
    // next loop() iteration, concluded it had "been idle forever," and
    // snapped straight back to SCREEN_IDLE milliseconds later. Looked
    // like a one-frame "flash" instead of a real 20s wake — this is what
    // actually keeps it awake.
    lastInteractionAt = millis();
  }
  // The other i2c1-only bit — the Pi's CMD_CHECK_OTA arrived at the paired
  // RP2040 since this board last asked (see rs485.js's header and
  // rs485_node/src/modules/DialBridge.h's onDialI2CRequest()). Just a flag here, not an
  // immediate checkForOTA() call — that function is blocking (WiFi
  // connect + HTTP) and belongs at its usual single call site in loop(),
  // not invoked ad-hoc from inside the fast ~20ms i2c1 poll. No mutex
  // needed: unlike `state`/pendingChange above, this flag is only ever
  // touched from loop()'s own call stack (pollRp2040() here, and loop()
  // itself below) — never from a different core/interrupt context.
  if (pushBuf[DIAL_PUSH_LEN] & 0x02) otaCheckRequested = true;
  portEXIT_CRITICAL(&stateMux);
  needsRedraw = true;
}

// ── Rotary encoder ──────────────────────────────────────────────────────
// A genuinely faithful port of Elecrow's own confirmed-working encTaskSafe()
// this time — a dedicated FreeRTOS task polling every 2ms, NOT an
// interrupt. That distinction is the actual fix, not a style choice: an
// ISR fires on every real electrical transition, including every bounce a
// mechanical encoder's contacts produce during a single detent click (real
// bench evidence: delta=-15 from one click). A fixed-rate 2ms poll simply
// can't see bounces faster than its own sample period — it inherently
// low-pass-filters the signal by construction, which no amount of
// after-the-fact software debouncing on an edge-triggered ISR fully
// replicates. Elecrow pins this to core 0 (separate from the main
// loop()'s core 1) — matched here for the same reason: sampling must not
// get starved by whatever else is running on the loop() core.
volatile int encoderDelta = 0;
portMUX_TYPE encoderMux = portMUX_INITIALIZER_UNLOCKED; // cross-CORE safe, unlike noInterrupts()/interrupts() — this task runs on a different core than loop()

void encoderPollTask(void* pvParameters) {
  int previousA = digitalRead(ENCODER_PIN_A);
  while (true) {
    int currentA = digitalRead(ENCODER_PIN_A);
    // Reacts to BOTH edges of A now, not rising-only like Elecrow's
    // original — real bench evidence ("only every other click registers")
    // showed this specific encoder's detents don't all land on A's rising
    // edge alone; some land on the falling edge instead. The direction
    // formula (B relative to A's new level) is the standard quadrature
    // relationship and holds for either edge — it's an XOR-style relation,
    // not something specific to rising transitions.
    if (currentA != previousA) {
      int b = digitalRead(ENCODER_PIN_B);
      portENTER_CRITICAL(&encoderMux);
      // Direction flipped from the first attempt — real bench feedback
      // ("rotation is reversed") confirmed CW/CCW were swapped.
      if (b != currentA) encoderDelta--;
      else encoderDelta++;
      portEXIT_CRITICAL(&encoderMux);
    }
    previousA = currentA;
    vTaskDelay(pdMS_TO_TICKS(2));
  }
}

// Consumes accumulated encoder ticks since the last call and applies them
// to whatever the current screen means by "rotate" — menu cycling, target
// adjustment, or volume adjustment. Called from the main loop, not the
// polling task, so it can safely touch LVGL/state (guarded against both
// the task above and the I2C callback with their own spinlocks).
// Unconditional regardless of faultCount/maintenanceDueCount — see this
// file's header on why this dial never gates input on fault/maintenance
// state.
void processEncoder() {
  portENTER_CRITICAL(&encoderMux);
  int delta = encoderDelta;
  encoderDelta = 0;
  portEXIT_CRITICAL(&encoderMux);
  if (delta == 0) return;

  lastInteractionAt = millis();
  portENTER_CRITICAL(&stateMux);
  switch (currentScreen) {
    case SCREEN_CLOCK:
      currentScreen = SCREEN_MENU;
      break;
    case SCREEN_MENU: {
      int count = menuItemCount();
      menuSelection = (menuSelection + (delta > 0 ? 1 : -1) + count) % count;
      break;
    }
    case SCREEN_CHANNELS: {
      int count = channelRowCount();
      channelSelection = (channelSelection + (delta > 0 ? 1 : -1) + count) % count;
      break;
    }
    case SCREEN_THERMOSTAT: {
      float next = state.targetF + delta * TARGET_STEP_F;
      state.targetF = constrain(next, TARGET_MIN_F, TARGET_MAX_F);
      pendingChange = true;
      lastLocalEditAtMs = millis();
      break;
    }
    default: break; // STATUS screen is read-only, rotating there does nothing
  }
  portEXIT_CRITICAL(&stateMux);

  switch (currentScreen) {
    case SCREEN_MENU:        showMenuScreen();        break;
    case SCREEN_CHANNELS:    showChannelsScreen();    break;
    case SCREEN_THERMOSTAT:  showThermostatScreen();  break;
    default: break;
  }
}

// ── Global tap/press handling ────────────────────────────────────────────
// Handles the physical knob PRESS everywhere, and touch on screens with no
// competing interactive widget (IDLE/CLOCK — see touchpadReadCb()'s
// gating; STATUS now has its own Mark Done button when maintenance is due,
// see below). Thermostat carries a real draggable LVGL arc
// (thermostatArcEventCb below), and Menu items are individually tappable
// now (menuItemTapEventCb) — this function deliberately no longer
// special-cases any of their content for TOUCH. The knob press still goes
// through this function unconditionally everywhere, including those
// screens (see checkEncoderButton()) — it's a separate input path from
// touch, not gated the same way. Real user-reported bug this replaced:
// the old design made a bare touch tap ALSO mean "toggle Spotify" on the
// Sound screen, which left no way back once you'd toggled it. The knob
// press is now a uniformly safe "back to menu" gesture on every screen
// that has one, never a toggle. CLOCK also used to only respond to
// rotation (spin to reach the menu) — tap/press now does the exact same
// thing rotation already did, so any input gets you off the clock.
void onTap() {
  lastInteractionAt = millis();
  portENTER_CRITICAL(&stateMux);
  if (currentScreen == SCREEN_IDLE) {
    currentScreen = SCREEN_CLOCK;
    pendingTapEvent = 1; // wake
  } else if (currentScreen == SCREEN_CLOCK) {
    // Straight to Thermostat, not the menu — that's the screen actually
    // used day to day; Menu is still one press/tap away FROM there (see
    // the branch below), or reachable by rotating from Clock instead of
    // tapping, per explicit ask.
    currentScreen = SCREEN_THERMOSTAT;
  } else if (currentScreen == SCREEN_MENU) {
    pendingTapEvent = 2; // menuSelect
    currentScreen = screenForMenuIndex(menuSelection);
    if (currentScreen == SCREEN_CHANNELS) channelSelection = rowForChannelId(state.channelId);
  } else if (currentScreen == SCREEN_CHANNELS) {
    // Press = pick the highlighted row (it starts on the current channel,
    // so a press straight away just goes back unchanged).
    selectChannelLocked(channelIdForRow(channelSelection));
    currentScreen = SCREEN_MENU;
  } else if (currentScreen == SCREEN_THERMOSTAT || currentScreen == SCREEN_STATUS) {
    pendingTapEvent = 4; // returnToMenu
    currentScreen = SCREEN_MENU;
  }
  portEXIT_CRITICAL(&stateMux);

  switch (currentScreen) {
    case SCREEN_CLOCK:       showClockScreen();       break;
    case SCREEN_MENU:        showMenuScreen();        break;
    case SCREEN_CHANNELS:    showChannelsScreen();    break;
    case SCREEN_THERMOSTAT:  showThermostatScreen();  break;
    case SCREEN_STATUS:      showStatusScreen();      break;
    default: break;
  }
}

// Menu items are individually tappable now — tapping ANY item jumps
// straight to it, regardless of which one was currently selected by
// rotation. The index tapped is passed as this callback's user_data at
// registration time (see showMenuScreen()). Scrolling to an item and
// pressing the knob still works too (see onTap()'s SCREEN_MENU branch,
// unchanged) — the two are independent, not competing, entry points.
void menuItemTapEventCb(lv_event_t* e) {
  int index = (int)(intptr_t)lv_event_get_user_data(e);
  lastInteractionAt = millis();
  portENTER_CRITICAL(&stateMux);
  menuSelection = index;
  pendingTapEvent = 2; // menuSelect
  currentScreen = screenForMenuIndex(index);
  if (currentScreen == SCREEN_CHANNELS) channelSelection = rowForChannelId(state.channelId);
  portEXIT_CRITICAL(&stateMux);

  switch (currentScreen) {
    case SCREEN_CHANNELS:   showChannelsScreen();   break;
    case SCREEN_CLOCK:      showClockScreen();      break; // Home
    case SCREEN_THERMOSTAT: showThermostatScreen(); break;
    case SCREEN_STATUS:     showStatusScreen();     break;
    default: break;
  }
}

// Tapping a row on the Spotify Channel screen picks it outright — the same
// as rotating to it and pressing the knob. user_data is the row (0 = None).
// Loads the menu screen, never redraws this one from inside its own row's
// click (showChannelsScreen() would delete the row being handled).
void channelRowTapEventCb(lv_event_t* e) {
  int row = (int)(intptr_t)lv_event_get_user_data(e);
  lastInteractionAt = millis();
  portENTER_CRITICAL(&stateMux);
  channelSelection = row;
  selectChannelLocked(channelIdForRow(row));
  currentScreen = SCREEN_MENU;
  portEXIT_CRITICAL(&stateMux);
  showMenuScreen();
}

// Fires on an actual touch-drag/click on the arc (confirmed against
// lv_arc.c: lv_arc_set_value(), called below and from processEncoder(),
// does NOT send LV_EVENT_VALUE_CHANGED — only real user interaction does —
// so encoder-driven updates can't feed back into this and double-apply).
void thermostatArcEventCb(lv_event_t* e) {
  lv_obj_t* arc = (lv_obj_t*)lv_event_get_target(e);
  float newTarget = lv_arc_get_value(arc) / 10.0f;
  portENTER_CRITICAL(&stateMux);
  state.targetF = constrain(newTarget, TARGET_MIN_F, TARGET_MAX_F);
  pendingChange = true;
  lastLocalEditAtMs = millis();
  portEXIT_CRITICAL(&stateMux);
  lastInteractionAt = millis();

  char targetStr[8];
  snprintf(targetStr, sizeof(targetStr), "%.0f\xC2\xB0", state.targetF);
  lv_label_set_text(thermostatTargetLabel, targetStr);
}

// Persistent-widget variant of drawStatusBadge() below — that one assumes
// a fresh lv_obj_clean() happened this call (fine for Clock, which still
// fully recreates every redraw); Thermostat creates its widgets
// once, so a badge dot needs to be created once too and just shown/hidden
// in place, or it would silently accumulate a new dot every single redraw.
void updateStatusBadge(lv_obj_t** dotHandle, lv_obj_t* parent) {
  bool show = state.faultCount > 0 || state.maintenanceDueCount > 0;
  if (*dotHandle == nullptr) {
    *dotHandle = lv_obj_create(parent);
    lv_obj_set_size(*dotHandle, 14, 14);
    lv_obj_set_style_radius(*dotHandle, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_border_width(*dotHandle, 0, 0);
    lv_obj_clear_flag(*dotHandle, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(*dotHandle, LV_ALIGN_TOP_MID, 0, 14);
  }
  lv_obj_set_style_bg_color(*dotHandle, state.faultCount > 0 ? COLOR_DANGER : COLOR_WARNING, 0);
  if (show) lv_obj_clear_flag(*dotHandle, LV_OBJ_FLAG_HIDDEN);
  else lv_obj_add_flag(*dotHandle, LV_OBJ_FLAG_HIDDEN);
}

// Physical knob press, read via the PCF8574 expander (not a direct GPIO —
// see this file's header). Polled, not interrupt-driven: PCF8574 has an
// IRQ pin per-expander, not per-button, and touch already uses the same
// expander's IRQ line for its own purpose — simple edge-detected polling
// here avoids sharing/muxing that interrupt for a control that only needs
// to feel responsive, not real-time.
bool lastEncoderBtnState = true; // PCF8574 INPUT_PULLUP convention: HIGH = released
void checkEncoderButton() {
  uint8_t raw = pcf8574.digitalRead(PCF_ENCODER_BTN, true); // 2nd arg matches Elecrow's own example's call shape for this library version
  bool pressed = raw == LOW;
  static bool lastPressed = false; // debug-only, separate from lastEncoderBtnState below
  if (pressed != lastPressed) {
    Serial.printf("[Dial] encoder button raw=%d pressed=%d\n", raw, pressed);
    lastPressed = pressed;
  }
  if (pressed && lastEncoderBtnState) onTap(); // falling edge only
  lastEncoderBtnState = !pressed;
}

void checkIdleTimeout() {
  unsigned long timeout = (currentScreen == SCREEN_MENU || currentScreen == SCREEN_CHANNELS) ? MENU_TIMEOUT_MS : IDLE_TIMEOUT_MS;
  if (currentScreen != SCREEN_IDLE && millis() - lastInteractionAt > timeout) {
    currentScreen = SCREEN_IDLE;
    showIdleScreen();
  }
}

// Tracks time-of-day continuously (not just on wake) — see BACKLIGHT_PIN's
// own comment. Applying this regardless of screen state, not just on a
// wake transition, means the backlight is already correctly dimmed by the
// time any wake happens (PIR or a real tap) instead of flashing full-
// bright for one frame first. Only ever writes when the target level
// actually changes, so this is a cheap comparison on every other loop()
// iteration, not a PWM write every ~20ms.
int currentBacklightLevel = -1; // -1 forces the very first call to always write
void updateBacklight() {
  bool isNight = state.hour >= NIGHT_START_HOUR || state.hour < NIGHT_END_HOUR;
  int target = isNight ? BACKLIGHT_NIGHT : BACKLIGHT_FULL;
  if (target == currentBacklightLevel) return;
  currentBacklightLevel = target;
  analogWrite(BACKLIGHT_PIN, target);
}

void refreshActiveScreen() {
  switch (currentScreen) {
    case SCREEN_CLOCK:       showClockScreen();       break;
    case SCREEN_THERMOSTAT:  showThermostatScreen();  break;
    case SCREEN_STATUS:      showStatusScreen();      break;
    // Menu item count/labels depend on faultCount/maintenanceDueCount (see
    // menuItemCount()) — redrawn here too so Status appearing/disappearing
    // (e.g. a fault clearing itself while someone's just sitting on the
    // menu) shows up live instead of only on the next navigation.
    case SCREEN_MENU:        showMenuScreen();        break;
    // Live too — the list can finish arriving, or change, while it's open.
    case SCREEN_CHANNELS:    showChannelsScreen();    break;
    default: break; // IDLE doesn't depend on pushed state
  }
}

// ── LVGL screens ──────────────────────────────────────────────────────
// Widget creation kept simple and re-created per redraw rather than
// diffed/updated in place — at this update rate (once per ~poll reply,
// not every frame) that's simpler and plenty fast, and avoids a class of
// stale-widget-handle bugs while this is still unverified against real
// hardware. Revisit for partial updates once real hardware bring-up shows
// it's needed. (Declarations moved up near lvDisplay/lvIndev — Arduino only
// auto-forward-declares FUNCTIONS, not globals, and onTap()/
// checkEncoderButton() above reference these directly.)

// Small ambient corner badge — never blocks or covers the screen's main
// content, just a glanceable "something needs attention, check the app"
// indicator. Called from every screen except IDLE/MENU/STATUS (STATUS
// already shows the detail; MENU/IDLE keep it out to stay uncluttered —
// the badge's whole job is being visible on the screens someone's
// actually using to control something).
void drawStatusBadge(lv_obj_t* parent) {
  if (state.faultCount == 0 && state.maintenanceDueCount == 0) return;
  lv_color_t badgeColor = state.faultCount > 0 ? COLOR_DANGER : COLOR_WARNING;

  lv_obj_t* dot = lv_obj_create(parent);
  lv_obj_set_size(dot, 14, 14);
  lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
  lv_obj_set_style_bg_color(dot, badgeColor, 0);
  lv_obj_set_style_border_width(dot, 0, 0);
  lv_obj_clear_flag(dot, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_align(dot, LV_ALIGN_TOP_MID, 0, 14);
}

void showIdleScreen() {
  lv_obj_clean(screenIdle);
  lv_obj_set_style_bg_color(screenIdle, lv_color_black(), 0);
  lv_scr_load(screenIdle);
}

// ── Weather icons ────────────────────────────────────────────────────────
// Simple flat glyphs built entirely from basic shapes (circles/rounded
// rects) — no image assets or custom fonts needed, matching this dial's
// existing "pure programmatic LVGL widgets" build (same approach as every
// other screen here). category is astro.js's own small icon enum (0-9 —
// see rs485.js's POLL_DIAL header for the full list); this is the ONE
// place that needs to know how to actually DRAW each of those 10 values.
// Draws into a size x size invisible box aligned relative to `parent`'s
// center — layout untested against the real panel yet, tune spacing
// during bring-up like every other pixel value in this file.
lv_obj_t* drawWeatherIcon(lv_obj_t* parent, uint8_t category, int size, int xOfs, int yOfs) {
  lv_obj_t* box = lv_obj_create(parent);
  lv_obj_set_size(box, size, size);
  lv_obj_set_style_bg_opa(box, LV_OPA_TRANSP, 0);
  lv_obj_set_style_border_width(box, 0, 0);
  lv_obj_clear_flag(box, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_clear_flag(box, LV_OBJ_FLAG_CLICKABLE);
  lv_obj_align(box, LV_ALIGN_CENTER, xOfs, yOfs);

  lv_color_t sunColor = lv_color_hex(0xF2B84B);
  lv_color_t moonColor = lv_color_hex(0xB4B1AC);
  lv_color_t lightCloud = lv_color_hex(0xD9D0BE);  // partly cloudy, day or night — closer to the sun/moon, kept lighter
  lv_color_t darkCloud  = lv_color_hex(0xA69C89);  // every other cloud-bearing category — overcast/precip/storm
  // astro.js decides night from the real sunset; there's never a sun after
  // dark — the two night categories swap it for a plain gray moon.
  bool hasSun = (category == 0 || category == 1);
  bool hasMoon = (category == 8 || category == 9);
  bool hasCloud = (category != 0 && category != 8);
  lv_color_t cloudColor = (category == 1 || category == 9) ? lightCloud : darkCloud;

  if (hasSun || hasMoon) { // same disc either way — big alone, smaller and up-left behind a cloud
    int discSize = hasCloud ? (int)(size * 0.42f) : (int)(size * 0.62f);
    lv_obj_t* disc = lv_obj_create(box);
    lv_obj_set_size(disc, discSize, discSize);
    lv_obj_set_style_radius(disc, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(disc, hasMoon ? moonColor : sunColor, 0);
    lv_obj_set_style_border_width(disc, 0, 0);
    lv_obj_clear_flag(disc, LV_OBJ_FLAG_SCROLLABLE);
    int discOfs = hasCloud ? (int)(size * -0.18f) : 0;
    lv_obj_align(disc, LV_ALIGN_CENTER, discOfs, discOfs);
  }

  if (hasCloud) {
    int bodyW = (int)(size * 0.7f), bodyH = (int)(size * 0.38f);
    int yBase = (int)(size * 0.08f);
    lv_obj_t* body = lv_obj_create(box);
    lv_obj_set_size(body, bodyW, bodyH);
    lv_obj_set_style_radius(body, bodyH / 2, 0);
    lv_obj_set_style_bg_color(body, cloudColor, 0);
    lv_obj_set_style_border_width(body, 0, 0);
    lv_obj_clear_flag(body, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(body, LV_ALIGN_CENTER, 0, yBase);

    // Two overlapping circles as the cloud's "bumps" — a common simplified
    // cloud-silhouette trick, no custom path drawing needed.
    int bumpL = (int)(size * 0.34f), bumpR = (int)(size * 0.29f);
    lv_obj_t* leftBump = lv_obj_create(box);
    lv_obj_set_size(leftBump, bumpL, bumpL);
    lv_obj_set_style_radius(leftBump, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(leftBump, cloudColor, 0);
    lv_obj_set_style_border_width(leftBump, 0, 0);
    lv_obj_clear_flag(leftBump, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(leftBump, LV_ALIGN_CENTER, (int)(-bodyW * 0.22f), yBase - (int)(bodyH * 0.45f));

    lv_obj_t* rightBump = lv_obj_create(box);
    lv_obj_set_size(rightBump, bumpR, bumpR);
    lv_obj_set_style_radius(rightBump, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(rightBump, cloudColor, 0);
    lv_obj_set_style_border_width(rightBump, 0, 0);
    lv_obj_clear_flag(rightBump, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(rightBump, LV_ALIGN_CENTER, (int)(bodyW * 0.2f), yBase - (int)(bodyH * 0.5f));
  }

  if (category == 3) { // fog — 3 thin horizontal bars, no cloud shape at all
    for (int i = 0; i < 3; i++) {
      lv_obj_t* bar = lv_obj_create(box);
      lv_obj_set_size(bar, (int)(size * (0.75f - i * 0.12f)), (int)(size * 0.09f));
      lv_obj_set_style_radius(bar, LV_RADIUS_CIRCLE, 0);
      lv_obj_set_style_bg_color(bar, darkCloud, 0);
      lv_obj_set_style_border_width(bar, 0, 0);
      lv_obj_clear_flag(bar, LV_OBJ_FLAG_SCROLLABLE);
      lv_obj_align(bar, LV_ALIGN_CENTER, 0, (int)(size * (0.12f * i - 0.1f)));
    }
  } else if (category == 4 || category == 5) { // drizzle (2 short drops) / rain (3 longer drops)
    int count = (category == 5) ? 3 : 2;
    int dropH = (category == 5) ? (int)(size * 0.22f) : (int)(size * 0.14f);
    for (int i = 0; i < count; i++) {
      lv_obj_t* drop = lv_obj_create(box);
      lv_obj_set_size(drop, (int)(size * 0.07f), dropH);
      lv_obj_set_style_radius(drop, LV_RADIUS_CIRCLE, 0);
      lv_obj_set_style_bg_color(drop, COLOR_ACCENT, 0);
      lv_obj_set_style_border_width(drop, 0, 0);
      lv_obj_clear_flag(drop, LV_OBJ_FLAG_SCROLLABLE);
      int spread = (int)(size * 0.14f); // was 0.28 — drops read as one shower, not three separate streaks
      int x = (count == 3) ? (i - 1) * spread : (i == 0 ? -1 : 1) * (int)(spread * 0.6f);
      lv_obj_align(drop, LV_ALIGN_CENTER, x, (int)(size * 0.36f));
    }
  } else if (category == 6) { // snow — dots instead of drops
    for (int i = 0; i < 3; i++) {
      int fs = (int)(size * 0.09f);
      lv_obj_t* flake = lv_obj_create(box);
      lv_obj_set_size(flake, fs, fs);
      lv_obj_set_style_radius(flake, LV_RADIUS_CIRCLE, 0);
      lv_obj_set_style_bg_color(flake, lv_color_white(), 0);
      lv_obj_set_style_border_width(flake, 0, 0);
      lv_obj_clear_flag(flake, LV_OBJ_FLAG_SCROLLABLE);
      int spread = (int)(size * 0.28f);
      lv_obj_align(flake, LV_ALIGN_CENTER, (i - 1) * spread, (int)(size * (0.34f + (i % 2) * 0.12f)));
    }
  } else if (category == 7) { // thunderstorm — a single bolt-colored bar under a dark cloud
    lv_obj_t* bolt = lv_obj_create(box);
    lv_obj_set_size(bolt, (int)(size * 0.1f), (int)(size * 0.28f));
    lv_obj_set_style_radius(bolt, (int)(size * 0.03f), 0);
    lv_obj_set_style_bg_color(bolt, COLOR_WARNING, 0);
    lv_obj_set_style_border_width(bolt, 0, 0);
    lv_obj_clear_flag(bolt, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(bolt, LV_ALIGN_CENTER, 0, (int)(size * 0.36f));
  }

  return box;
}

// 12-hour, not military — hour arrives as 0-23 from the server. Shared by
// the clock time and the forecast strip's hour labels below.
int hour12Of(uint8_t h) { int h12 = h % 12; return h12 == 0 ? 12 : h12; }
const char* ampmOf(uint8_t h) { return h < 12 ? "AM" : "PM"; }

// Redesigned per explicit ask: date on its own line, current conditions
// with an icon + short description, whether/when rain's expected TODAY,
// and a 3-point (+3h/+6h/+9h) forecast strip so a glance answers "what
// should I wear." All positions below are a best-effort layout against
// this panel's known 480x480 round geometry (chord width shrinks the
// farther a row sits from vertical center) — unverified against the real
// screen yet, tune during bring-up like every other pixel value in this
// file.
void showClockScreen() {
  lv_obj_clean(screenClock);
  lv_obj_set_style_bg_color(screenClock, COLOR_BG, 0);

  static const char* WEEKDAYS[7] = { "Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday" };
  static const char* CONDITIONS[8] = { "Clear", "Partly Cloudy", "Cloudy", "Foggy", "Drizzle", "Rain", "Snow", "Thunderstorms" };

  char dateStr[24];
  snprintf(dateStr, sizeof(dateStr), "%s, %d/%d", WEEKDAYS[state.weekday % 7], state.month, state.day);
  lv_obj_t* dateLabel = lv_label_create(screenClock);
  lv_label_set_text(dateLabel, dateStr);
  lv_obj_set_style_text_color(dateLabel, COLOR_MUTED, 0);
  lv_obj_set_style_text_font(dateLabel, &lv_font_montserrat_14, 0);
  lv_obj_align(dateLabel, LV_ALIGN_CENTER, 0, -195);

  char timeStr[12];
  snprintf(timeStr, sizeof(timeStr), "%d:%02d %s", hour12Of(state.hour), state.minute, ampmOf(state.hour));
  lv_obj_t* time = lv_label_create(screenClock);
  lv_label_set_text(time, timeStr);
  lv_obj_set_style_text_color(time, COLOR_TEXT, 0);
  lv_obj_set_style_text_font(time, &lv_font_montserrat_48, 0);
  lv_obj_align(time, LV_ALIGN_CENTER, 0, -145);

  // "Stale/no data" only ever means one thing on a bench-tested dial with
  // no RP2040 companion node wired up yet: it's never received a real
  // POLL_DIAL push, so every weather field is still at its power-on
  // default — not a bug, just nothing real to show yet. Rather than
  // render a full row of fake 0°s, fall back to one plain line, same
  // spirit as the original screen's own stale handling.
  if (state.weatherStale) {
    lv_obj_t* weather = lv_label_create(screenClock);
    lv_label_set_text(weather, "Weather: no data yet");
    lv_obj_set_style_text_color(weather, COLOR_MUTED, 0);
    lv_obj_set_style_text_font(weather, &lv_font_montserrat_28, 0);
    lv_obj_align(weather, LV_ALIGN_CENTER, 0, -30);
    drawStatusBadge(screenClock);
    lv_scr_load(screenClock);
    return;
  }

  // Current conditions — icon on the left, big temp + short description
  // stacked to its right, as one visual group.
  drawWeatherIcon(screenClock, state.weatherCategory, 64, -80, -55);
  char nowTempStr[8];
  snprintf(nowTempStr, sizeof(nowTempStr), "%.0f\xC2\xB0", state.outdoorF);
  lv_obj_t* nowTemp = lv_label_create(screenClock);
  lv_label_set_text(nowTemp, nowTempStr);
  lv_obj_set_style_text_color(nowTemp, COLOR_TEXT, 0);
  lv_obj_set_style_text_font(nowTemp, &lv_font_montserrat_48, 0);
  lv_obj_align(nowTemp, LV_ALIGN_CENTER, 5, -70);

  lv_obj_t* nowCondition = lv_label_create(screenClock);
  lv_label_set_text(nowCondition, CONDITIONS[state.weatherCategory % 8]);
  lv_obj_set_style_text_color(nowCondition, COLOR_MUTED, 0);
  lv_obj_set_style_text_font(nowCondition, &lv_font_montserrat_14, 0);
  lv_obj_align(nowCondition, LV_ALIGN_CENTER, 5, -35);

  // Rain today — the one thing worth a full sentence rather than an icon,
  // since "when" is the actual useful part and an icon alone can't say that.
  char rainStr[32];
  if (state.rainHour == 255) {
    snprintf(rainStr, sizeof(rainStr), "No rain expected today");
  } else {
    snprintf(rainStr, sizeof(rainStr), "Rain expected ~%d %s", hour12Of(state.rainHour), ampmOf(state.rainHour));
  }
  lv_obj_t* rainLabel = lv_label_create(screenClock);
  lv_label_set_text(rainLabel, rainStr);
  lv_obj_set_style_text_color(rainLabel, state.rainHour == 255 ? COLOR_MUTED : COLOR_ACCENT, 0);
  lv_obj_set_style_text_font(rainLabel, &lv_font_montserrat_14, 0);
  lv_obj_align(rainLabel, LV_ALIGN_CENTER, 0, 10);

  // 3-point forecast strip (+3h/+6h/+9h) — hour label on top, icon in the
  // middle, temp on the bottom, one column per point. Column x-spread
  // (±130px) chosen to stay well inside this row's chord width at y~150
  // (~366px per the panel's 480px round geometry), not just centered
  // blindly.
  for (int i = 0; i < 3; i++) {
    int hoursAhead = (i + 1) * 3; // 3, 6, 9
    int colX = (i - 1) * 130;
    bool valid = state.forecastValidMask & (1 << i);

    uint8_t futureHour = (state.hour + hoursAhead) % 24;
    char hourLabel[8];
    snprintf(hourLabel, sizeof(hourLabel), "%d %s", hour12Of(futureHour), ampmOf(futureHour));
    lv_obj_t* hourLbl = lv_label_create(screenClock);
    lv_label_set_text(hourLbl, hourLabel);
    lv_obj_set_style_text_color(hourLbl, COLOR_MUTED, 0);
    lv_obj_set_style_text_font(hourLbl, &lv_font_montserrat_14, 0);
    lv_obj_align(hourLbl, LV_ALIGN_CENTER, colX, 72);

    drawWeatherIcon(screenClock, valid ? state.forecastCategory[i] : 2, 44, colX, 112);

    char tempLbl[8];
    if (valid) snprintf(tempLbl, sizeof(tempLbl), "%.0f\xC2\xB0", state.forecastTempF[i]);
    else snprintf(tempLbl, sizeof(tempLbl), "--");
    lv_obj_t* temp = lv_label_create(screenClock);
    lv_label_set_text(temp, tempLbl);
    lv_obj_set_style_text_color(temp, COLOR_TEXT, 0);
    lv_obj_set_style_text_font(temp, &lv_font_montserrat_14, 0);
    lv_obj_align(temp, LV_ALIGN_CENTER, colX, 155);
  }

  drawStatusBadge(screenClock);
  lv_scr_load(screenClock);
}

void showMenuScreen() {
  lv_obj_clean(screenMenu);
  lv_obj_set_style_bg_color(screenMenu, COLOR_BG, 0);

  int count = menuItemCount();
  if (menuSelection >= count) menuSelection = count - 1; // Status can vanish out from under an existing selection

  // Spotify Channel opens showChannelsScreen(). There's no volume control
  // anywhere anymore — zones pass audio through at line level, so loudness
  // is set at the source (see server/services/sound.js's header).
  const char* labels[MENU_ITEM_CAPACITY] = { "Home", "Spotify Channel", "Thermostat", "Status" };
  const int ySpacing = 70;
  for (int i = 0; i < count; i++) {
    bool selected = (i == menuSelection);
    // Centered as a group regardless of how many items are showing (2 vs
    // 3) — was a fixed (i-1)*ySpacing, which only centered correctly for
    // exactly 3 items.
    int yOffset = (int)((i - (count - 1) / 2.0f) * ySpacing);

    // Pill highlight behind the selected item — color alone (the old
    // design) doesn't read as "selected" nearly as clearly as a filled
    // shape does. Also doubles as the tap target: tapping ANY item's pill
    // (not just the currently-selected one) jumps straight to that
    // screen, via menuItemTapEventCb — a much bigger, more forgiving hit
    // area than the label text alone would be.
    lv_obj_t* pill = lv_obj_create(screenMenu);
    lv_obj_set_size(pill, 320, 56); // was 260 — "Spotify Channel" at font 28 needs the room; still inside the round face at the outermost row (±105px)
    lv_obj_set_style_radius(pill, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(pill, COLOR_ACCENT, 0);
    lv_obj_set_style_bg_opa(pill, selected ? LV_OPA_COVER : LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(pill, 0, 0);
    lv_obj_clear_flag(pill, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(pill, LV_ALIGN_CENTER, 0, yOffset);
    lv_obj_add_event_cb(pill, menuItemTapEventCb, LV_EVENT_CLICKED, (void*)(intptr_t)i);

    lv_obj_t* item = lv_label_create(screenMenu);
    lv_label_set_text(item, labels[i]);
    lv_obj_set_style_text_font(item, &lv_font_montserrat_28, 0);
    bool spotifyOn = (i == 1 && state.channelId != 0); // Spotify Channel, while this zone is tuned to one
    lv_obj_set_style_text_color(item, selected ? lv_color_white() : spotifyOn ? COLOR_SPOTIFY : COLOR_MUTED, 0);
    lv_obj_align(item, LV_ALIGN_CENTER, 0, yOffset);
    lv_obj_clear_flag(item, LV_OBJ_FLAG_CLICKABLE); // the pill behind it is the real tap target — this just avoids the label swallowing/duplicating the pill's own click
    // "Status" only ever appears in this loop while it's actually got
    // something to show (see menuItemCount()), so the dot next to it is
    // unconditional here — no separate due-check needed anymore. It's
    // always the last item when present, so `count - 1` (not a fixed
    // index) is what still finds it correctly now that Home shifted
    // everything else's position by one.
    if (i == count - 1 && statusItemVisible()) {
      lv_obj_t* dot = lv_obj_create(screenMenu);
      lv_obj_set_size(dot, 10, 10);
      lv_obj_set_style_radius(dot, LV_RADIUS_CIRCLE, 0);
      lv_obj_set_style_bg_color(dot, state.faultCount > 0 ? COLOR_DANGER : COLOR_WARNING, 0);
      lv_obj_set_style_border_width(dot, 0, 0);
      lv_obj_align_to(dot, item, LV_ALIGN_OUT_RIGHT_MID, 8, 0);
    }
  }
  lv_scr_load(screenMenu);
}

// The Spotify Channel screen: None plus every channel by name, rotate to
// move the highlight, press (or tap a row) to tune this dial's sound zone
// to it. Up to CHANNEL_ROWS_VISIBLE rows at once, scrolled to keep the
// highlight in view; the zone's current channel is green with a check.
// Rebuilt from scratch every redraw, same as the menu.
const int CHANNEL_ROWS_VISIBLE = 5;
void showChannelsScreen() {
  lv_obj_clean(screenChannels);
  lv_obj_set_style_bg_color(screenChannels, COLOR_BG, 0);

  lv_obj_t* title = lv_label_create(screenChannels);
  lv_label_set_text(title, "Spotify Channel");
  lv_obj_set_style_text_font(title, &lv_font_montserrat_14, 0);
  lv_obj_set_style_text_color(title, COLOR_MUTED, 0);
  lv_obj_align(title, LV_ALIGN_TOP_MID, 0, 40);

  // Why only None might be listed.
  const char* note = !nodeHasChannels ? "Update this dial's node to list channels"
    : (fetchingChannels || channels.version == 0) ? "Loading channels..."
    : nullptr;
  if (note) {
    lv_obj_t* noteLabel = lv_label_create(screenChannels);
    lv_label_set_text(noteLabel, note);
    lv_obj_set_style_text_font(noteLabel, &lv_font_montserrat_14, 0);
    lv_obj_set_style_text_color(noteLabel, COLOR_MUTED, 0);
    lv_obj_align(noteLabel, LV_ALIGN_BOTTOM_MID, 0, -40);
  }

  int count = channelRowCount();
  if (channelSelection >= count) channelSelection = count - 1; // a channel can vanish out from under the highlight
  int visible = count < CHANNEL_ROWS_VISIBLE ? count : CHANNEL_ROWS_VISIBLE;
  int first = channelSelection - visible / 2;
  if (first < 0) first = 0;
  if (first > count - visible) first = count - visible;

  const int ySpacing = 62;
  for (int slot = 0; slot < visible; slot++) {
    int row = first + slot;
    bool selected = (row == channelSelection);
    bool current = channelIdForRow(row) == state.channelId;
    int yOffset = (int)((slot - (visible - 1) / 2.0f) * ySpacing);

    lv_obj_t* pill = lv_obj_create(screenChannels);
    lv_obj_set_size(pill, 320, 52);
    lv_obj_set_style_radius(pill, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(pill, COLOR_ACCENT, 0);
    lv_obj_set_style_bg_opa(pill, selected ? LV_OPA_COVER : LV_OPA_TRANSP, 0);
    lv_obj_set_style_border_width(pill, 0, 0);
    lv_obj_clear_flag(pill, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_align(pill, LV_ALIGN_CENTER, 0, yOffset);
    lv_obj_add_event_cb(pill, channelRowTapEventCb, LV_EVENT_CLICKED, (void*)(intptr_t)row);

    char text[DIAL_CHANNEL_NAME_LEN + 8];
    snprintf(text, sizeof(text), "%s%s", current ? LV_SYMBOL_OK " " : "", row == 0 ? "None" : channels.names[row - 1]);
    lv_obj_t* label = lv_label_create(screenChannels);
    lv_label_set_text(label, text);
    lv_label_set_long_mode(label, LV_LABEL_LONG_DOT);
    lv_obj_set_width(label, 290);
    lv_obj_set_style_text_align(label, LV_TEXT_ALIGN_CENTER, 0);
    lv_obj_set_style_text_font(label, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(label, selected ? lv_color_white() : current ? COLOR_SPOTIFY : COLOR_MUTED, 0);
    lv_obj_align(label, LV_ALIGN_CENTER, 0, yOffset);
    lv_obj_clear_flag(label, LV_OBJ_FLAG_CLICKABLE); // the pill behind it is the tap target
  }
  lv_scr_load(screenChannels);
}

// Mirrors web/src/components/ThermoDial.jsx: a circular arc showing target
// position within the safety range, colored by calling state. Draggable —
// see thermostatArcEventCb and this file's header comment on the
// create-once/update-in-place pattern these two screens use.
void showThermostatScreen() {
  bool firstTime = (thermostatArc == nullptr);
  if (firstTime) {
    lv_obj_set_style_bg_color(screenThermostat, COLOR_BG, 0);

    // 400px arc on a 480px round face — fills the screen with just enough
    // margin that the ring itself isn't clipped by the bezel. Was 260px,
    // which read as a small gauge floating in a lot of dead space.
    thermostatArc = lv_arc_create(screenThermostat);
    lv_obj_set_size(thermostatArc, 400, 400);
    lv_arc_set_range(thermostatArc, (int)(TARGET_MIN_F * 10), (int)(TARGET_MAX_F * 10));
    lv_obj_set_style_arc_width(thermostatArc, 26, LV_PART_MAIN);
    lv_obj_set_style_arc_color(thermostatArc, COLOR_TRACK, LV_PART_MAIN);
    lv_obj_set_style_arc_width(thermostatArc, 26, LV_PART_INDICATOR);
    lv_obj_set_style_arc_rounded(thermostatArc, true, LV_PART_INDICATOR);
    lv_obj_align(thermostatArc, LV_ALIGN_CENTER, 0, 0);
    lv_obj_add_event_cb(thermostatArc, thermostatArcEventCb, LV_EVENT_VALUE_CHANGED, NULL);
    // Knob restored (an earlier revision hid it and marked the arc
    // read-only) — dragging it to set the target directly is the point.

    lv_obj_t* backdrop = lv_obj_create(screenThermostat);
    lv_obj_set_size(backdrop, 300, 300);
    lv_obj_set_style_radius(backdrop, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_color(backdrop, COLOR_CARD, 0);
    lv_obj_set_style_border_width(backdrop, 0, 0);
    lv_obj_clear_flag(backdrop, LV_OBJ_FLAG_SCROLLABLE);
    lv_obj_clear_flag(backdrop, LV_OBJ_FLAG_CLICKABLE); // must not steal touches meant for the arc around it
    lv_obj_align(backdrop, LV_ALIGN_CENTER, 0, 0);

    // "HEATING"/"COOLING"/"IDLE" pill — the calling state was previously
    // only visible as the arc's color, which isn't self-explanatory on
    // its own.
    thermostatModeBadge = lv_label_create(screenThermostat);
    lv_obj_set_style_text_font(thermostatModeBadge, &lv_font_montserrat_14, 0);
    lv_obj_set_style_pad_hor(thermostatModeBadge, 14, 0);
    lv_obj_set_style_pad_ver(thermostatModeBadge, 6, 0);
    lv_obj_set_style_radius(thermostatModeBadge, LV_RADIUS_CIRCLE, 0);
    lv_obj_set_style_bg_opa(thermostatModeBadge, LV_OPA_20, 0);
    lv_obj_align(thermostatModeBadge, LV_ALIGN_CENTER, 0, -75);

    thermostatTargetLabel = lv_label_create(screenThermostat);
    lv_obj_set_style_text_font(thermostatTargetLabel, &lv_font_montserrat_48, 0);
    lv_obj_align(thermostatTargetLabel, LV_ALIGN_CENTER, 0, -15);

    thermostatCurrentLabel = lv_label_create(screenThermostat);
    lv_obj_set_style_text_color(thermostatCurrentLabel, COLOR_MUTED, 0);
    lv_obj_align(thermostatCurrentLabel, LV_ALIGN_CENTER, 0, 40);

    // Humidity/CO2 readouts — same numbers EnvironmentRow.jsx shows on the
    // web app, just plain text here rather than a range bar (screen
    // space). Stacked vertically, not sharing one line — a real CO2
    // reading can hit 4-5 digits, and "45% RH   1842 ppm CO2" on one line
    // was already tight with placeholder numbers, let alone real ones.
    thermostatHumidityLabel = lv_label_create(screenThermostat);
    lv_obj_set_style_text_font(thermostatHumidityLabel, &lv_font_montserrat_14, 0);
    lv_obj_align(thermostatHumidityLabel, LV_ALIGN_BOTTOM_MID, 0, -34);

    thermostatCo2Label = lv_label_create(screenThermostat);
    lv_obj_set_style_text_font(thermostatCo2Label, &lv_font_montserrat_14, 0);
    lv_obj_align(thermostatCo2Label, LV_ALIGN_BOTTOM_MID, 0, -14);

    // No on-screen back button — the knob press is always "back to menu"
    // here (see onTap()), and a dedicated button turned out to be more
    // trouble than it was worth on a round face (see git history: it was
    // getting clipped by the bezel).
  }

  lv_color_t arcColor = state.safetyActive ? COLOR_DANGER
    : state.callingHeat ? COLOR_HEAT
    : state.callingCool ? COLOR_COOL
    : COLOR_ACCENT;
  lv_obj_set_style_arc_color(thermostatArc, arcColor, LV_PART_INDICATOR);
  lv_obj_set_style_bg_color(thermostatArc, arcColor, LV_PART_KNOB); // the draggable handle defaults to the LVGL theme's own accent otherwise — real bench feedback ("volume is orange") turned out to be this, not the indicator fill
  lv_arc_set_value(thermostatArc, (int)(state.targetF * 10));

  const char* modeText = state.safetyActive ? "SAFETY" : state.callingHeat ? "HEATING" : state.callingCool ? "COOLING" : "IDLE";
  lv_label_set_text(thermostatModeBadge, modeText);
  lv_obj_set_style_text_color(thermostatModeBadge, arcColor, 0);
  lv_obj_set_style_bg_color(thermostatModeBadge, arcColor, 0);

  char targetStr[8];
  snprintf(targetStr, sizeof(targetStr), "%.0f\xC2\xB0", state.targetF);
  lv_label_set_text(thermostatTargetLabel, targetStr);
  lv_obj_set_style_text_color(thermostatTargetLabel, COLOR_TEXT, 0);

  char currentStr[24];
  snprintf(currentStr, sizeof(currentStr), "now %.1f\xC2\xB0", state.currentF);
  lv_label_set_text(thermostatCurrentLabel, currentStr);

  // Healthy/borderline/unhealthy thresholds — humidity per common indoor
  // air quality guidance (30-50% ideal, 20-60% acceptable, outside that
  // either too dry or promoting mold/dust mites); CO2 per ASHRAE-style
  // guidance (<800ppm good, 800-1200 acceptable, >1200 poor ventilation).
  lv_color_t co2Color = state.co2 < 800 ? COLOR_SUCCESS
    : state.co2 <= 1200 ? COLOR_WARNING
    : COLOR_DANGER;

  // Most zones only ever carry an SCD41 (co2 only — see this file's header
  // on humidityAvailable/DialState) — showing "0% RH" in danger-red on a
  // zone that will never have a real humidity reading was a real bug, not
  // a cosmetic one; this is the fix.
  char humidityStr[20];
  if (state.humidityAvailable) {
    snprintf(humidityStr, sizeof(humidityStr), "%.0f%% RH", state.humidity);
    lv_label_set_text(thermostatHumidityLabel, humidityStr);
    lv_obj_set_style_text_color(thermostatHumidityLabel,
      (state.humidity >= 30 && state.humidity <= 50) ? COLOR_SUCCESS
      : (state.humidity >= 20 && state.humidity <= 60) ? COLOR_WARNING
      : COLOR_DANGER, 0);
  } else {
    lv_label_set_text(thermostatHumidityLabel, "No RH sensor");
    lv_obj_set_style_text_color(thermostatHumidityLabel, COLOR_MUTED, 0);
  }

  char co2Str[24];
  snprintf(co2Str, sizeof(co2Str), "%.0f ppm CO2", state.co2);
  lv_label_set_text(thermostatCo2Label, co2Str);
  lv_obj_set_style_text_color(thermostatCo2Label, co2Color, 0);

  updateStatusBadge(&thermostatBadgeDot, screenThermostat);
  lv_scr_load(screenThermostat);
}

// The Status screen's one real action — faults clear on their own (see
// this file's header/faults.js), but maintenance needs an explicit "I did
// it," and this is that button. Optimistically zeroes the local count so
// the screen (and the menu, once you back out) update instantly instead of
// waiting for the next push; the next real POLL_DIAL push still carries
// the authoritative count, same "optimistic, server confirms" pattern as
// the Spotify channel pick (selectChannelLocked()).
void maintenanceDoneBtnEventCb(lv_event_t* e) {
  lastInteractionAt = millis();
  portENTER_CRITICAL(&stateMux);
  pendingTapEvent = 5; // markMaintenanceDone
  state.maintenanceDueCount = 0;
  // Real bug fixed (2026-09-29): every sibling handler (thermostatArcEventCb,
  // selectChannelLocked()) sets this; this one never did.
  // Without it, applyPush()'s grace-window check saw a stale (or zero)
  // lastLocalEditAtMs and treated the edit as already-expired on the very
  // NEXT i2c1 exchange (~20ms later) — clearing pendingTapEvent back to 0
  // long before the Pi's ~1s RS485 poll ever got a chance to see tapEvent=5
  // in a reply. The button looked like it worked (local count zeroed,
  // screen updated) but the server never actually completed the task —
  // confirmed by the count reverting back to "due" within about a second,
  // once the next push carried the server's still-unchanged count back in.
  lastLocalEditAtMs = millis();
  portEXIT_CRITICAL(&stateMux);
  showStatusScreen();
}

// Faults are read-only here — counts only, see this file's header on why
// no fault/maintenance text is rendered — they clear on their own once the
// underlying condition resolves. Maintenance gets one real action (the
// Mark Done button above) since "due" doesn't resolve itself. All-clear
// state shown in green so checking this screen is reassuring, not just an
// alert surface.
void showStatusScreen() {
  lv_obj_clean(screenStatus);
  lv_obj_set_style_bg_color(screenStatus, COLOR_BG, 0);

  lv_obj_t* card = lv_obj_create(screenStatus);
  lv_obj_set_size(card, 340, 340);
  lv_obj_set_style_radius(card, LV_RADIUS_CIRCLE, 0);
  lv_obj_set_style_bg_color(card, COLOR_CARD, 0);
  lv_obj_set_style_border_width(card, 0, 0);
  lv_obj_clear_flag(card, LV_OBJ_FLAG_SCROLLABLE);
  lv_obj_align(card, LV_ALIGN_CENTER, 0, 0);

  // No on-screen back button — the knob press is always "back to menu"
  // (see onTap()).

  char versionStr[20];
  snprintf(versionStr, sizeof(versionStr), "v%s", FIRMWARE_VERSION);
  lv_obj_t* version = lv_label_create(screenStatus);
  lv_label_set_text(version, versionStr);
  lv_obj_set_style_text_font(version, &lv_font_montserrat_14, 0);
  lv_obj_set_style_text_color(version, COLOR_MUTED, 0);
  lv_obj_align(version, LV_ALIGN_TOP_MID, 0, 40);

  bool allClear = state.faultCount == 0 && state.maintenanceDueCount == 0;

  lv_obj_t* icon = lv_label_create(screenStatus);
  lv_label_set_text(icon, allClear ? LV_SYMBOL_OK : LV_SYMBOL_WARNING);
  lv_obj_set_style_text_font(icon, &lv_font_montserrat_48, 0);
  lv_obj_set_style_text_color(icon, allClear ? COLOR_SUCCESS : COLOR_DANGER, 0);
  lv_obj_align(icon, LV_ALIGN_CENTER, 0, -70);

  if (allClear) {
    lv_obj_t* label = lv_label_create(screenStatus);
    lv_label_set_text(label, "All normal");
    lv_obj_set_style_text_font(label, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(label, COLOR_TEXT, 0);
    lv_obj_align(label, LV_ALIGN_CENTER, 0, -10);
  } else {
    char faultStr[24];
    snprintf(faultStr, sizeof(faultStr), "%d fault%s", state.faultCount, state.faultCount == 1 ? "" : "s");
    lv_obj_t* faultLabel = lv_label_create(screenStatus);
    lv_label_set_text(faultLabel, faultStr);
    lv_obj_set_style_text_font(faultLabel, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(faultLabel, state.faultCount > 0 ? COLOR_DANGER : COLOR_MUTED, 0);
    lv_obj_align(faultLabel, LV_ALIGN_CENTER, 0, -20);

    char maintStr[32];
    snprintf(maintStr, sizeof(maintStr), "%d maintenance due", state.maintenanceDueCount);
    lv_obj_t* maintLabel = lv_label_create(screenStatus);
    lv_label_set_text(maintLabel, maintStr);
    lv_obj_set_style_text_font(maintLabel, &lv_font_montserrat_28, 0);
    lv_obj_set_style_text_color(maintLabel, state.maintenanceDueCount > 0 ? COLOR_WARNING : COLOR_MUTED, 0);
    lv_obj_align(maintLabel, LV_ALIGN_CENTER, 0, 20);

    if (state.maintenanceDueCount > 0) {
      // The one real action on this screen — see maintenanceDoneBtnEventCb()
      // above. Touch works directly (touchpadReadCb() treats Status as
      // having its own widget while this button exists); the knob press
      // still means "back to menu" everywhere, unchanged, so there's no
      // ambiguity between the two gestures.
      lv_obj_t* btn = lv_obj_create(screenStatus);
      lv_obj_set_size(btn, 220, 60);
      lv_obj_set_style_radius(btn, LV_RADIUS_CIRCLE, 0);
      lv_obj_set_style_bg_color(btn, COLOR_ACCENT, 0);
      lv_obj_set_style_border_width(btn, 0, 0);
      lv_obj_clear_flag(btn, LV_OBJ_FLAG_SCROLLABLE);
      lv_obj_align(btn, LV_ALIGN_BOTTOM_MID, 0, -36);
      lv_obj_add_event_cb(btn, maintenanceDoneBtnEventCb, LV_EVENT_CLICKED, NULL);

      lv_obj_t* btnLabel = lv_label_create(btn);
      lv_label_set_text(btnLabel, "Mark Done");
      lv_obj_set_style_text_font(btnLabel, &lv_font_montserrat_28, 0);
      lv_obj_set_style_text_color(btnLabel, lv_color_white(), 0);
      lv_obj_center(btnLabel);
    } else {
      lv_obj_t* hint = lv_label_create(screenStatus);
      lv_label_set_text(hint, "See the app for details");
      lv_obj_set_style_text_color(hint, COLOR_MUTED, 0);
      lv_obj_align(hint, LV_ALIGN_BOTTOM_MID, 0, -20);
    }
  }

  lv_scr_load(screenStatus);
}

// ── Display/touch driver init ────────────────────────────────────────
// LVGL v9 flush callback signature: px_map is a raw uint8_t* buffer, not
// the v8 lv_color_t* — confirmed against the installed lv_display.h
// (lv_display_flush_cb_t). LV_COLOR_16_SWAP still applies to raw RGB565
// byte order the same way; wrong either way shows up immediately as a
// red/blue channel swap, not a subtle bug.
void displayFlushCb(lv_display_t* disp, const lv_area_t* area, uint8_t* pxMap) {
  uint32_t w = area->x2 - area->x1 + 1;
  uint32_t h = area->y2 - area->y1 + 1;
  static uint32_t flushCount = 0;
  flushCount++;
  if (flushCount <= 20 || flushCount % 50 == 0) {
    Serial.printf("[Dial] displayFlushCb #%lu area=(%d,%d)-(%d,%d) size=%lux%lu\n",
      (unsigned long)flushCount, area->x1, area->y1, area->x2, area->y2, (unsigned long)w, (unsigned long)h);
  }
#if (LV_COLOR_16_SWAP != 0)
  gfx->draw16bitBeRGBBitmap(area->x1, area->y1, (uint16_t*)pxMap, w, h);
#else
  gfx->draw16bitRGBBitmap(area->x1, area->y1, (uint16_t*)pxMap, w, h);
#endif
  lv_display_flush_ready(disp);
}

bool touchPressed = false;
void touchpadReadCb(lv_indev_t* indev, lv_indev_data_t* data) {
  uint8_t n = touch.touched();
  static uint8_t lastN = 0;
  if (n != lastN) {
    Serial.printf("[Dial] touch.touched() = %d\n", n);
    lastN = n;
  }
  if (n) {
    CST_TS_Point p = touch.getPoint(0);
    Serial.printf("[Dial] touch point x=%d y=%d\n", p.x, p.y);
    data->point.x = p.x;
    data->point.y = p.y;
    data->state = LV_INDEV_STATE_PR;
    touchPressed = true;
  } else {
    data->state = LV_INDEV_STATE_REL;
    // Only fires onTap() (this file's own global raw-touch dispatcher) on
    // screens with no competing interactive LVGL widget. Thermostat
    // has a real draggable arc; Menu items and Spotify Channel rows
    // are individually tappable too (menuItemTapEventCb/channelRowTapEventCb); Status grows
    // its own Mark Done button whenever maintenance is actually due — see
    // showStatusScreen() — calling onTap() on top of any of these would
    // fire its OWN generic action on every touch release (undoing a drag,
    // jumping to whatever menuSelection happened to be instead of the item
    // actually tapped, or bouncing straight back to the menu before the
    // button's own tap registers). Idle/Clock/an all-clear or fault-only
    // Status have no competing widget, so the plain global tap (wake,
    // tap-to-enter-menu on Clock, tap-anywhere-to-go-back on Status) still
    // applies there.
    bool hasOwnWidgets = currentScreen == SCREEN_THERMOSTAT ||
      currentScreen == SCREEN_MENU || currentScreen == SCREEN_CHANNELS ||
      (currentScreen == SCREEN_STATUS && state.maintenanceDueCount > 0);
    if (touchPressed && !hasOwnWidgets) onTap();
    touchPressed = false;
  }
}

void LVGL_DISPLAY_INIT() {
  lv_init();
  // Without an explicit tick source, LVGL's internal clock stays frozen at
  // zero forever — confirmed missing by direct comparison against
  // Elecrow's actual working example (lv_tick_set_cb(millis) right after
  // lv_init() there). A frozen tick means every LVGL-internal periodic
  // timer never fires, INCLUDING the touch indev's auto-created read timer
  // (lv_indev_create() creates one internally, but it never actually runs
  // if LVGL never sees time pass) — this alone plausibly explains touch
  // being completely silent while this file's own hand-rolled polling
  // (encoder button, called directly from loop(), untouched by LVGL's
  // clock) worked the whole time.
  lv_tick_set_cb(millis);
  Serial.println("[Dial] lv_init done, tick source set");

  // Wire0 (touch + PCF8574's own internal bus) has to be up BEFORE the
  // PCF8574 is touched at all — pcf8574.begin() talks over I2C itself.
  // This was previously ordered backwards (Wire.begin() lived down in
  // LVGL_TOUCH_INIT(), called AFTER this function's pcf8574.begin()) — a
  // real bug, not just a style choice; moved here to match Elecrow's own
  // working example's setup() order exactly.
  Wire.begin(I2C_SDA_PIN, I2C_SCL_PIN);
  // Real production incident (2026-09-28): with no explicit timeout, a
  // wedged/crash-looping paired RP2040 could make Wire.endTransmission()/
  // Wire.requestFrom() in pollRp2040() below block indefinitely waiting on
  // a response that was never coming — which hangs THIS board's entire
  // loop() (pollRp2040() runs synchronously, every 20ms, inline), freezing
  // the screen on whatever it last drew and making touch/knob input dead,
  // even though this board's own firmware was never at fault. 50ms is
  // comfortably longer than a healthy exchange ever needs (see
  // RP2040_POLL_INTERVAL_MS's own 20ms cadence) but short enough that a
  // truly wedged companion just costs one skipped poll instead of the
  // whole UI. Every call site already has its own graceful "not reachable
  // this cycle, try again next tick" fallback — this is what actually lets
  // that fallback trigger instead of never getting the chance to.
  Wire.setTimeOut(50);

  // pcf8574.begin() failing (real evidence, not assumed) means it's not
  // ACKing at PCF8574_ADDR (0x21) — since touch (a DIFFERENT chip on this
  // SAME bus) does ACK, the bus itself works, so this is either the wrong
  // address for this board revision or a hardware fault isolated to the
  // expander. A real scan settles it outright instead of guessing another
  // address.
  Serial.println("[Dial] I2C scan on Wire0:");
  for (uint8_t addr = 1; addr < 127; addr++) {
    Wire.beginTransmission(addr);
    if (Wire.endTransmission() == 0) Serial.printf("[Dial]   found device at 0x%02X\n", addr);
  }

  pcf8574.pinMode(PCF_TOUCH_RESET, OUTPUT);
  pcf8574.pinMode(PCF_TOUCH_IRQ, OUTPUT);
  pcf8574.pinMode(PCF_LCD_POWER, OUTPUT);
  pcf8574.pinMode(PCF_LCD_RESET, OUTPUT);
  pcf8574.pinMode(PCF_ENCODER_BTN, INPUT_PULLUP);
  bool pcfOk = pcf8574.begin();
  Serial.printf("[Dial] pcf8574.begin() = %d\n", pcfOk);

  // LCD power + reset sequence — timings matched to Elecrow's own
  // confirmed-working example, not guessed.
  pcf8574.digitalWrite(PCF_LCD_POWER, HIGH);
  delay(100);
  pcf8574.digitalWrite(PCF_LCD_RESET, HIGH);
  delay(100);
  pcf8574.digitalWrite(PCF_LCD_RESET, LOW);
  delay(120);
  pcf8574.digitalWrite(PCF_LCD_RESET, HIGH);
  delay(120);
  Serial.println("[Dial] LCD reset sequence done");

  pinMode(BACKLIGHT_PIN, OUTPUT);
  analogWrite(BACKLIGHT_PIN, BACKLIGHT_FULL); // updateBacklight() (loop()) takes over dynamically from here
  Serial.println("[Dial] Backlight on, calling gfx->begin()...");

  // gfx->begin()'s return value was previously never checked — if RGB
  // panel init fails (this needs a ~450KB framebuffer, likely from PSRAM;
  // see this file's header on PSRAM being mandatory), the code would
  // silently carry on with a broken/nonexistent display and never say why.
  bool gfxOk = gfx->begin();
  Serial.printf("[Dial] gfx->begin() = %d\n", gfxOk);
  if (!gfxOk) {
    Serial.println("[Dial] FATAL: gfx->begin() failed — check PSRAM (Tools > PSRAM > OPI PSRAM) and the RGB timing/pin values.");
    while (true) delay(1000); // stop here, loudly, rather than proceed with a dead display
  }

  // Real root cause of "everything I set to blue renders as orange" — this
  // exact ST7701 panel needs its MADCTL register's BGR bit set explicitly.
  // Elecrow's own reference does this SEPARATELY from the gfx constructor
  // (their own comment: "so blue... stays blue") — I'd copied their
  // Arduino_RGB_Display/ESP32RGBPanel/SWSPI constructor calls but missed
  // this standalone command, since the REAL installed Arduino_RGB_Display
  // constructor has no BGR parameter to carry it implicitly. Swapping R
  // and B in 0x3B82F6 (this file's blue accent) gives almost exactly
  // 0xF6823B — a strong orange — which is exactly what was reported.
  panelInitBus->beginWrite();
  panelInitBus->writeCommand(0x36); // MADCTL
  panelInitBus->write(0x08);        // BGR bit set
  panelInitBus->endWrite();

  gfx->fillScreen(gfx->color565(0, 0, 0)); // BLACK isn't defined in the installed library (confirmed by grep, not assumed) — color565() is on the base Arduino_GFX class so this can't go stale the same way
  Serial.println("[Dial] fillScreen done");


  static const uint32_t bufPixels = 480 * 40; // partial buffer — full 480x480x2B (450KB) doesn't fit typical LVGL config; PSRAM makes this comfortable
  static const uint32_t bufBytes = bufPixels * 2; // RGB565 = 2 bytes/pixel, matches draw16bitRGBBitmap()
  lvBuf1 = (uint8_t*)heap_caps_malloc(bufBytes, MALLOC_CAP_SPIRAM);
  Serial.printf("[Dial] LVGL buffer alloc = %p (%lu bytes)\n", lvBuf1, (unsigned long)bufBytes);
  if (!lvBuf1) {
    Serial.println("[Dial] FATAL: LVGL buffer allocation failed — PSRAM likely not enabled/available.");
    while (true) delay(1000);
  }

  // LVGL v9 registration API — confirmed against the installed
  // lv_display.h (lv_display_create/set_flush_cb/set_buffers/
  // set_color_format), replacing this file's original v8 lv_disp_drv_t-
  // struct pattern. Color format set explicitly (RGB565) rather than
  // relying on whatever lv_display_create()'s default happens to be —
  // gfx->draw16bitRGBBitmap() below requires it, so this isn't optional.
  lvDisplay = lv_display_create(480, 480);
  lv_display_set_color_format(lvDisplay, LV_COLOR_FORMAT_RGB565);
  lv_display_set_flush_cb(lvDisplay, displayFlushCb);
  lv_display_set_buffers(lvDisplay, lvBuf1, NULL, bufBytes, LV_DISPLAY_RENDER_MODE_PARTIAL);

  // Root-cause fix for "orange showing up everywhere I never asked for
  // it" — lv_display_create() auto-applies LVGL's built-in default theme
  // (confirmed in the installed lv_display.c) with color_secondary =
  // lv_palette_main(LV_PALETTE_RED). Every default-themed part I hadn't
  // explicitly recolored myself (focus/press states, and apparently
  // whatever that stray top-left glyph belongs to) was quietly pulling
  // from that red-toned secondary, which reads as orange on this panel.
  // Re-running the theme init with BOTH primary and secondary set to
  // COLOR_ACCENT (blue) — confirmed via source that passing different
  // colors than the cached theme forces a real rebuild, not a no-op —
  // eliminates every remaining red/orange default in one place instead of
  // chasing individual widget parts.
  lv_theme_t* theme = lv_theme_default_init(lvDisplay, COLOR_ACCENT, COLOR_ACCENT, false, LV_FONT_DEFAULT);
  lv_display_set_theme(lvDisplay, theme);
}

void LVGL_TOUCH_INIT() {
  // Touch reset/IRQ live behind the PCF8574 (see this file's header) — Wire
  // is already up and the expander already begun by LVGL_DISPLAY_INIT()
  // above, which must run first.
  pcf8574.digitalWrite(PCF_TOUCH_RESET, HIGH);
  delay(100);
  pcf8574.digitalWrite(PCF_TOUCH_RESET, LOW);
  delay(120);
  pcf8574.digitalWrite(PCF_TOUCH_RESET, HIGH);
  delay(120);
  pcf8574.digitalWrite(PCF_TOUCH_IRQ, HIGH);
  delay(120);

  bool touchOk = touch.begin(&Wire, TOUCH_I2C_ADDR);
  Serial.printf("[Dial] touch.begin() = %d (addr 0x%02X)\n", touchOk, TOUCH_I2C_ADDR);

  // LVGL v9 registration API — confirmed against the installed
  // lv_indev.h (lv_indev_create/set_type/set_read_cb). set_display() was
  // previously missing — confirmed as a real gap by direct comparison
  // against Elecrow's working example, which calls it explicitly rather
  // than relying on any automatic association with the default display.
  lvIndev = lv_indev_create();
  lv_indev_set_type(lvIndev, LV_INDEV_TYPE_POINTER);
  lv_indev_set_read_cb(lvIndev, touchpadReadCb);
  lv_indev_set_display(lvIndev, lvDisplay);
}

// Parses two "X.Y.Z" strings and returns true only if `server` is strictly
// greater than `current` — a real numeric comparison, not string equality.
// See the "Real production evidence" comment at this function's one call
// site (checkForOTA()) for the downgrade loop this replaced.
bool isServerVersionNewer(const String& server, const char* current) {
  int sMaj = 0, sMin = 0, sPatch = 0, cMaj = 0, cMin = 0, cPatch = 0;
  sscanf(server.c_str(), "%d.%d.%d", &sMaj, &sMin, &sPatch);
  sscanf(current, "%d.%d.%d", &cMaj, &cMin, &cPatch);
  if (sMaj != cMaj) return sMaj > cMaj;
  if (sMin != cMin) return sMin > cMin;
  return sPatch > cPatch;
}

// ── WiFi/HTTP OTA — see this file's header on why this exists instead of
// the RS485-based scheme the RP2040 nodes use ──────────────────────────
// Deliberately BLOCKING and called from loop(), not a separate task — a
// normal check (no update available) is a few seconds of WiFi connect +
// one small HTTP GET, and an actual download+flash over WiFi is realistically
// SECONDS, not the multi-minute affair RS485-at-9600-baud makes it for the
// RP2040 nodes — so a brief, infrequent (every 6h) freeze of touch/encoder/
// display during a check was judged an acceptable, simple tradeoff against
// the real complexity of doing this safely from a second task. WiFi is
// connected only for the duration of a check, then torn back down —
// this board has no other use for it, and there's no reason to leave a
// radio running (power/interference) between checks.
void checkForOTA() {
  Serial.println("[Dial] OTA: connecting to WiFi...");
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < WIFI_CONNECT_TIMEOUT_MS) {
    delay(200);
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("[Dial] OTA: WiFi connect failed/timed out — skipping this check.");
    WiFi.mode(WIFI_OFF);
    return;
  }
  Serial.printf("[Dial] OTA: WiFi connected, IP=%s\n", WiFi.localIP().toString().c_str());

  // No cert pinning (setInsecure()) — a deliberate, flagged tradeoff for a
  // hobbyist home-LAN device checking its own maker's server for a
  // firmware file, not something handling credentials. Still TLS-
  // encrypted in transit, just not certificate-validated.
  WiFiClientSecure client;
  client.setInsecure();
  HTTPClient http;

  String versionUrl = String("https://") + OTA_SERVER_HOST + "/console/dial-firmware/latest";
  if (!http.begin(client, versionUrl)) {
    Serial.println("[Dial] OTA: couldn't start version-check request.");
    WiFi.mode(WIFI_OFF);
    return;
  }
  int code = http.GET();
  if (code != 200) {
    Serial.printf("[Dial] OTA: version check HTTP %d\n", code);
    http.end();
    WiFi.mode(WIFI_OFF);
    return;
  }
  String body = http.getString();
  http.end();

  // Tiny, fixed-shape JSON ({"filename":"...","version":"..."} or null) —
  // hand-parsed rather than pulling in a JSON library for one small,
  // known response shape (see firmwareUpdate.js's getLatestDialFirmware()
  // for what actually produces this).
  int versionIdx = body.indexOf("\"version\":\"");
  int filenameIdx = body.indexOf("\"filename\":\"");
  if (versionIdx == -1 || filenameIdx == -1) {
    Serial.println("[Dial] OTA: no dial firmware uploaded on the server yet — nothing to do.");
    WiFi.mode(WIFI_OFF);
    return;
  }
  int versionStart = versionIdx + 11;
  String serverVersion = body.substring(versionStart, body.indexOf('"', versionStart));
  int filenameStart = filenameIdx + 12;
  String serverFilename = body.substring(filenameStart, body.indexOf('"', filenameStart));

  Serial.printf("[Dial] OTA: running %s, server has %s\n", FIRMWARE_VERSION, serverVersion.c_str());
  // Real production evidence: this used to be a plain string inequality
  // (serverVersion != FIRMWARE_VERSION), which treats ANY different
  // version as "available" — including an OLDER one. The very first time
  // a freshly-flashed board (running a version newer than whatever stale
  // .bin was still sitting on the server) checked in, it happily
  // downgraded itself right back to that older build. Compare numerically
  // instead, and only proceed if the server's version is actually greater.
  if (!isServerVersionNewer(serverVersion, FIRMWARE_VERSION)) {
    Serial.println("[Dial] OTA: server version is not newer — nothing to do.");
    WiFi.mode(WIFI_OFF);
    return;
  }

  String binUrl = String("https://") + OTA_SERVER_HOST + "/console/firmware/" + serverFilename + "/raw";
  if (!http.begin(client, binUrl)) {
    Serial.println("[Dial] OTA: couldn't start firmware download request.");
    WiFi.mode(WIFI_OFF);
    return;
  }
  code = http.GET();
  if (code != 200) {
    Serial.printf("[Dial] OTA: firmware download HTTP %d\n", code);
    http.end();
    WiFi.mode(WIFI_OFF);
    return;
  }
  int contentLength = http.getSize();
  if (contentLength <= 0) {
    Serial.println("[Dial] OTA: firmware download had no usable Content-Length — aborting.");
    client.stop(); // see the comment below — don't let http.end() try to gracefully
                    // tear down a connection whose body was never read.
    http.end();
    WiFi.mode(WIFI_OFF);
    return;
  }

  // Update.begin()/writeStream()/end() — the same ESP32 Update library
  // the RP2040 side uses its arduino-pico port of; writes into an
  // inactive flash partition, only marked bootable on a clean finish, so
  // an interrupted/corrupt download leaves this board running its OLD
  // firmware, not bricked.
  if (!Update.begin(contentLength)) {
    Serial.printf("[Dial] OTA: Update.begin(%d) failed: %s\n", contentLength, Update.errorString());
    // Real production evidence: at this point only the response HEADERS
    // have been read (getSize() above) — the full multi-hundred-KB-to-
    // multi-MB body is still sitting entirely unread in the TLS
    // connection. Letting http.end() attempt its normal graceful
    // close/reuse handling on a connection with that much unread data
    // pending is what actually crashed this board the first time this
    // fired for real (Guru Meditation, PC=0/EXCVADDR=0 — a corrupted
    // return address, consistent with a bad teardown deep in the TLS
    // stack). Force-closing the raw socket first sidesteps whatever that
    // path does, at the cost of not reusing the connection — irrelevant
    // here, this board is about to turn WiFi off anyway.
    client.stop();
    http.end();
    WiFi.mode(WIFI_OFF);
    return;
  }

  // NetworkClient*, not WiFiClient* — confirmed against the installed
  // HTTPClient.h; this core version's networking stack is built around a
  // NetworkClient base class (WiFiClient/WiFiClientSecure are typedefs/
  // subclasses of it now, not the other way around).
  NetworkClient* stream = http.getStreamPtr();
  size_t written = Update.writeStream(*stream);
  http.end();

  if (written != (size_t)contentLength) {
    Serial.printf("[Dial] OTA: wrote %u of %d bytes — aborting, staying on current firmware.\n", (unsigned)written, contentLength);
    Update.abort();
    WiFi.mode(WIFI_OFF);
    return;
  }

  if (!Update.end(true)) {
    Serial.printf("[Dial] OTA: Update.end() failed: %s — staying on current firmware.\n", Update.errorString());
    WiFi.mode(WIFI_OFF);
    return;
  }

  Serial.println("[Dial] OTA: update applied successfully, rebooting into new firmware.");
  delay(200); // let the Serial line actually flush before the reboot cuts it
  ESP.restart();
}

// ── Setup ────────────────────────────────────────────────────────────
void setup() {
  Serial.begin(115200);
  delay(100);
  Serial.println("[Dial] Serial up, starting setup()"); // if this never shows: USB CDC On Boot is off, or a crash happened before Serial.begin()

  // Plain INPUT (not INPUT_PULLUP) — matches Elecrow's own working setup
  // exactly; the board apparently already has whatever pull resistors this
  // encoder needs. Polling task (not an interrupt) started here, pinned to
  // core 0 same as Elecrow's own — see encoderPollTask()'s comment.
  pinMode(ENCODER_PIN_A, INPUT);
  pinMode(ENCODER_PIN_B, INPUT);
  xTaskCreatePinnedToCore(encoderPollTask, "ENC", 2048, NULL, 1, NULL, 0);

  LVGL_DISPLAY_INIT();
  Serial.println("[Dial] LVGL_DISPLAY_INIT done");
  LVGL_TOUCH_INIT(); // after LVGL_DISPLAY_INIT() — shares the PCF8574 it initializes
  Serial.println("[Dial] LVGL_TOUCH_INIT done");

  screenIdle       = lv_obj_create(NULL);
  screenClock      = lv_obj_create(NULL);
  screenMenu       = lv_obj_create(NULL);
  screenThermostat = lv_obj_create(NULL);
  screenStatus     = lv_obj_create(NULL);
  screenChannels   = lv_obj_create(NULL);
  showIdleScreen();
  Serial.println("[Dial] screens created, idle shown");

  // No separate Wire1 setup needed anymore — the dial bridge now rides
  // the SAME Wire (I2C_SDA_PIN/I2C_SCL_PIN, already begun above) that
  // touch/PCF8574 use, with this board as master (see pollRp2040(),
  // called from loop()). See this file's header for why.

  // SCD41-on-the-dial-cable relay — only found/read on a build where the
  // sensor is soldered to this bus (see the #include above); begin()
  // failing here is completely normal and expected on a build without
  // one, same "not found" tolerance every optional sensor in this whole
  // codebase already has.
  scd41Ready = scd41.begin(Wire);
  Serial.printf("[Dial] scd41.begin() = %d\n", scd41Ready);
  if (scd41Ready) scd41.startPeriodicMeasurement(); // begin() alone doesn't start sampling — readMeasurement() always returns "not ready" without this

  lastInteractionAt = millis();
  Serial.println("[Dial] Boot complete.");
}

// ── Main loop ────────────────────────────────────────────────────────
// Starts at (millis() - OTA_CHECK_INTERVAL_MS + OTA_FIRST_CHECK_DELAY_MS)
// rather than 0 so the FIRST check fires ~30s after boot instead of
// immediately — gives the dial a chance to be confirmed interactive
// before its very first (worst-case up-to-8s) WiFi connect attempt runs,
// see checkForOTA()'s comment on why this blocks.
unsigned long lastOtaCheckAt = 0 - OTA_CHECK_INTERVAL_MS + OTA_FIRST_CHECK_DELAY_MS;

void loop() {
  lv_timer_handler();
  processEncoder();
  checkEncoderButton();
  checkIdleTimeout();
  updateBacklight();
  readScd41(); // own slow interval internally — see SCD41_READ_INTERVAL_MS
  pollRp2040();

  if (needsRedraw) {
    needsRedraw = false;
    refreshActiveScreen();
  }

  if (otaCheckRequested || millis() - lastOtaCheckAt >= OTA_CHECK_INTERVAL_MS) {
    otaCheckRequested = false;
    lastOtaCheckAt = millis();
    checkForOTA();
  }
}
