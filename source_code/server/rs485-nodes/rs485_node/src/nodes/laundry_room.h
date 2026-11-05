/**
 * Laundry Room
 * ─────────────────────────────────────────────────────────────────
 * The dryer lint-trap light (LintLight.h): red blinks while the trap is due
 * and the door is open; the reset button blinks green and zeroes the count.
 * The server registers this board by itself — no Console step.
 *
 * Pins: 0/1/2 RS485 · 6 red light · 7 green light · 8 door reed (to GND) ·
 *       9 reset button (to GND)
 */
#pragma once
#include "../core/Core.h"
#include "../modules/LintLight.h"

NODE_IDENTITY(ROLE_LAUNDRY_ROOM, "laundry_room")

LintLight lintLight(/* red */ 6, /* green */ 7, /* reed */ 8, /* button */ 9);

Module* const NODE_MODULES[] = { &lintLight };
