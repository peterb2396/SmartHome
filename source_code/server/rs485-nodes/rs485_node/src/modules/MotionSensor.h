/**
 * MotionSensor — a PIR on one GPIO (shared core: src/core/Core.h)
 * ─────────────────────────────────────────────────────────────────
 * A rising edge does two independent things: SENSOR_MOTION = 1.0 in the
 * node's next REPORT (rs485.js runs the foyer-light automation off it, the
 * same as the Pi's own GPIO-22 PIR, gated by time of day server-side), and
 * SIGNAL_WAKE, which a DialBridge on the same node relays to its dial
 * within ~20ms (never gated). Neither knows whether the other exists.
 *
 * Wiring: PIR OUT → the pin; same 5V/GND as the rest of the board. The pin
 * is pulled down, so an unplugged PIR reads idle (the modules drive a clean
 * push-pull HIGH/LOW, which overrides the pull).
 *
 * Several on one node is fine — they all feed the same SENSOR_MOTION.
 */
#pragma once
#include "../core/Core.h"

class MotionSensor : public Module {
 public:
  explicit MotionSensor(int pin) : pin_(pin) {}
  uint8_t typeId() const override { return MODULE_MOTION; }

  void begin0() override {
    pinMode(pin_, INPUT_PULLDOWN);
    readings.declareEvent(SENSOR_MOTION); // reported every cycle, 0.0 or 1.0
  }

  // Rising-edge only, same convention as the Pi's own GPIO-22 PIR
  // (gpio.js's `createPin(22, 'in', 'rising')`) — a PIR's digital output is
  // already clean (no mechanical contact bounce to debounce, unlike a real
  // switch), and most modules hold their output HIGH for several seconds per
  // detection, so treating "currently HIGH" as a continuous re-trigger would
  // fire this repeatedly for one single walk-by. Plain polling (not an
  // interrupt) is fine here — loop() runs far faster than any PIR's output
  // pulse width, so a transition can't be missed between checks.
  void loop0() override {
    bool state = digitalRead(pin_) == HIGH;
    if (state && !lastState_) {
      readings.pulse(SENSOR_MOTION);
      signals.raise(SIGNAL_WAKE);
    }
    lastState_ = state;
  }

  void printDiagnostics() override {
    diagPrint("[RS485 Node] diag: pir(pin=%d currentLevel=%d)", pin_, digitalRead(pin_));
  }

 private:
  int pin_;
  bool lastState_ = false;
};
