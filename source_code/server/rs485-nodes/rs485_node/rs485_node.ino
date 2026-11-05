/**
 * RS485 node firmware — every RP2040 board on the bus
 * ─────────────────────────────────────────────────────────────────
 * Pick THIS board's node on the line below (one of src/nodes/*.h), then
 * upload. Everything else is in src/ — start at src/core/Core.h's header
 * for how the core, modules, and nodes fit together.
 */
#include "src/nodes/office.h"  // ← this board's node
#include "src/core/Runtime.h"

void setup() { nodeSetup0(); }
void loop() { nodeLoop0(); }
void setup1() { nodeSetup1(); }
void loop1() { nodeLoop1(); }
