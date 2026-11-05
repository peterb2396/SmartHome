/**
 * Dining Room
 * ─────────────────────────────────────────────────────────────────
 * No board built for this room yet — a placeholder with just climate
 * sensors (auto-detected) so the id is reserved and it compiles. Give it
 * its real modules when there's hardware: a DialBridge for a wall dial,
 * plus whatever only this room does.
 *
 * Pins: 0/1/2 RS485 · 4/5 climate (i2c0)
 */
#pragma once
#include "../core/Core.h"
#include "../modules/ClimateSensors.h"

NODE_IDENTITY(ROLE_DINING_ROOM, "dining_room")

ClimateSensors climate(/* sda */ 4, /* scl */ 5);

Module* const NODE_MODULES[] = { &climate };
