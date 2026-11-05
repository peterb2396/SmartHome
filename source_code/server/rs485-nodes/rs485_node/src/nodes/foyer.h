/**
 * Foyer — top of the stairs
 * ─────────────────────────────────────────────────────────────────
 * Wall dial for the upstairs comfort zone (which zone is set in the
 * Console). Temp/humidity/CO2 from a local SCD41/BME680 if one is on i2c0,
 * otherwise the SCD41 relayed over the dial cable.
 * One of three dials on that zone (foyer, bedroom 1, bedroom 2) — their
 * readings are averaged by each node's Console sensor weight.
 *
 * The house's only PIR (GPIO 3): drives the foyer light server-side and
 * wakes this dial instantly — see MotionSensor.h.
 *
 * Pins: 0/1/2 RS485 · 4/5 climate (i2c0) · 6/7 wall dial (i2c1) · 3 PIR
 */
#pragma once
#include "../core/Core.h"
#include "../modules/ClimateSensors.h"
#include "../modules/DialBridge.h"
#include "../modules/MotionSensor.h"

NODE_IDENTITY(ROLE_FOYER, "foyer")

ClimateSensors climate(/* sda */ 4, /* scl */ 5);
DialBridge dial(/* sda */ 6, /* scl */ 7);
MotionSensor stairsPir(/* pin */ 3);

Module* const NODE_MODULES[] = { &climate, &dial, &stairsPir };
