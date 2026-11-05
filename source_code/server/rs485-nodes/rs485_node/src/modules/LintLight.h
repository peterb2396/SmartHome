/**
 * LintLight — the dryer lint-trap reminder light (shared core:
 * src/core/Core.h)
 * ─────────────────────────────────────────────────────────────────
 *   - RED blinks 0.5s on / 0.5s off while the lint trap is due AND the
 *     door is open (reed switch). "Due" comes from the Pi, which counts
 *     finished dryer loads off SmartThings against a configurable
 *     threshold (10 by default) — see server/services/laundry.js. Door
 *     shut, or not due → red off.
 *   - RESET button (press it after emptying the lint trap) → red stops
 *     immediately, GREEN blinks GREEN_FLASH_BLINKS times at the same 0.5s
 *     cadence, and the press is latched and reported to the Pi until the Pi
 *     acks it, so the count still resets if the Pi was mid-restart.
 *
 * Door/button/blink logic runs in loop0() and never waits on a poll. If the
 * Pi goes quiet, the last "due" state it sent is kept. No I2C.
 *
 * ── Hardware ───────────────────────────────────────────────────────
 *   Reed switch, the usual door-contact type: closed while the magnet is
 *     next to it (door shut) — between its pin and GND (internal pull-up)
 *   Momentary push button, normally open — between its pin and GND
 *   Red + green light, HIGH = on (see LINT_LED_ACTIVE_HIGH). A GPIO can
 *     only source ~12mA at 3.3V: a plain LED with a series resistor
 *     (~220-330Ω) is fine direct; anything brighter needs a logic-level
 *     MOSFET/transistor per color (gate on the GPIO)
 *
 * ── Protocol (must match server/services/rs485.js's header) ────────
 *   POLL_LAUNDRY  (0x0B, master→node, 1B): [flags: bit0 lintDue, bit1 resetAck]
 *   LAUNDRY_STATE (0x88, node→master, 1B): [flags: bit0 doorOpen, bit1 resetPending]
 */
#pragma once
#include "../core/Core.h"

// Reed to GND with the internal pull-up: closed (door shut) reads LOW, so
// HIGH means open. A cut/unplugged reed wire also reads HIGH — fails toward
// showing the reminder, not hiding it. Flip for the opposite switch type.
const bool LINT_REED_HIGH_MEANS_OPEN = true;
const bool LINT_LED_ACTIVE_HIGH = true; // false if the light is switched by an inverting (active-low) stage

class LintLight : public Module {
 public:
  LintLight(int redPin, int greenPin, int reedPin, int buttonPin)
    : redPin_(redPin), greenPin_(greenPin), reedPin_(reedPin), buttonPin_(buttonPin) {}
  uint8_t typeId() const override { return MODULE_LINT_LIGHT; }

  void begin0() override {
    pinMode(redPin_, OUTPUT);
    pinMode(greenPin_, OUTPUT);
    setLight(redPin_, false);
    setLight(greenPin_, false);
    pinMode(reedPin_, INPUT_PULLUP);
    pinMode(buttonPin_, INPUT_PULLUP);
    delay(5); // let the pull-ups settle before the first read
    // Seed the debouncers with the real levels, so the door reads correctly
    // from the first loop() and a button held through boot isn't a press.
    reedRaw_ = doorOpen_ = readDoorOpenRaw();
    buttonRaw_ = buttonDown_ = digitalRead(buttonPin_) == LOW;
    logLine("[RS485 Node] Lint light: door %s at boot", doorOpen_ ? "open" : "closed");
  }

  void loop0() override {
    readInputs();
    updateLights();
  }

  bool handleFrame(uint8_t cmd, uint8_t* payload, uint8_t len) override {
    if (cmd != CMD_POLL_LAUNDRY || len < 1) return false;
    bool due = payload[0] & 0x01;
    // The Pi only sets resetAck after it has zeroed the count, so this same
    // poll's lintDue already reflects the reset. Until then, its lintDue
    // predates the press and is ignored.
    if (payload[0] & 0x02) resetPending_ = false;
    if (!resetPending_) {
      if (due != lintDue_) logLine("[RS485 Node] Lint trap %s", due ? "due" : "cleared");
      lintDue_ = due;
    }
    uint8_t state[1] = { (uint8_t)((doorOpen_ ? 0x01 : 0) | (resetPending_ ? 0x02 : 0)) };
    sendFrame(busAddress, CMD_LAUNDRY_STATE, state, 1);
    return true;
  }

  void printDiagnostics() override {
    diagPrint("[RS485 Node] diag: lint(due=%d doorOpen=%d resetPending=%d)", lintDue_, doorOpen_, resetPending_);
  }

 private:
  static const unsigned long BLINK_HALF_PERIOD_MS = 500; // 0.5s on, 0.5s off — both colors
  static const uint8_t GREEN_FLASH_BLINKS = 3;
  static const unsigned long DEBOUNCE_MS = 50;

  int redPin_, greenPin_, reedPin_, buttonPin_;
  bool lintDue_ = false;      // last value the Pi sent — kept if the bus goes quiet
  bool resetPending_ = false; // button pressed, not yet acked by the Pi
  bool doorOpen_ = false;     // debounced
  bool buttonDown_ = false;   // debounced
  bool reedRaw_ = false, buttonRaw_ = false;
  unsigned long reedChangedAt_ = 0, buttonChangedAt_ = 0;
  bool greenFlashActive_ = false;
  unsigned long greenFlashStartMs_ = 0;
  bool redBlinking_ = false;
  unsigned long redBlinkStartMs_ = 0;

  // `raw` has to hold steady for DEBOUNCE_MS before it replaces `current`.
  static bool debounce(bool raw, bool& lastRaw, unsigned long& changedAt, bool current) {
    unsigned long now = millis();
    if (raw != lastRaw) { lastRaw = raw; changedAt = now; }
    return (now - changedAt >= DEBOUNCE_MS) ? raw : current;
  }

  bool readDoorOpenRaw() {
    return (digitalRead(reedPin_) == HIGH) == LINT_REED_HIGH_MEANS_OPEN;
  }

  static void setLight(int pin, bool on) {
    digitalWrite(pin, on == LINT_LED_ACTIVE_HIGH ? HIGH : LOW);
  }

  void onResetPressed() {
    resetPending_ = true; // reported in every LAUNDRY_STATE until the Pi acks
    lintDue_ = false;     // red stops now, not on the next poll
    greenFlashActive_ = true;
    greenFlashStartMs_ = millis();
    logLine("[RS485 Node] Reset button pressed");
  }

  void readInputs() {
    bool wasOpen = doorOpen_;
    doorOpen_ = debounce(readDoorOpenRaw(), reedRaw_, reedChangedAt_, doorOpen_);
    if (doorOpen_ != wasOpen) logLine("[RS485 Node] Door %s", doorOpen_ ? "opened" : "closed");

    bool wasDown = buttonDown_;
    buttonDown_ = debounce(digitalRead(buttonPin_) == LOW, buttonRaw_, buttonChangedAt_, buttonDown_);
    if (buttonDown_ && !wasDown) onResetPressed();
  }

  void updateLights() {
    unsigned long now = millis();

    bool green = false;
    if (greenFlashActive_) {
      unsigned long elapsed = now - greenFlashStartMs_;
      if (elapsed >= (unsigned long)GREEN_FLASH_BLINKS * 2 * BLINK_HALF_PERIOD_MS) greenFlashActive_ = false;
      else green = (elapsed / BLINK_HALF_PERIOD_MS) % 2 == 0;
    }

    bool shouldBlink = lintDue_ && doorOpen_ && !resetPending_ && !greenFlashActive_;
    if (shouldBlink && !redBlinking_) redBlinkStartMs_ = now; // first phase is ON, the moment the door opens
    redBlinking_ = shouldBlink;
    bool red = redBlinking_ && ((now - redBlinkStartMs_) / BLINK_HALF_PERIOD_MS) % 2 == 0;

    setLight(redPin_, red);
    setLight(greenPin_, green);
  }
};
