/**
 * Attic — monitor-only zone
 * ─────────────────────────────────────────────────────────────────
 * No wall dial: a BME680 (temp/humidity/pressure/VOC) on i2c0 reporting to
 * the dashboard, auto-detected like any SCD41 would be.
 *
 * Pins: 0/1/2 RS485 · 4/5 climate (i2c0)
 */
#pragma once
#include "../core/Core.h"
#include "../modules/ClimateSensors.h"

NODE_IDENTITY(ROLE_ATTIC, "attic")

ClimateSensors climate(/* sda */ 4, /* scl */ 5);

Module* const NODE_MODULES[] = { &climate };
