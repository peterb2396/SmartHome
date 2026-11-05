/**
 * Zone audio board — one room's speaker-amp input switching
 * ─────────────────────────────────────────────────────────────────
 * Not a room: the same build goes in any room's amp, and which sound zone
 * it serves is set in the Console. NOT YET BUILT — see ZoneAudio.h.
 *
 * Pins: 0/1/2 RS485 · 6 TV detect · 7 select TV · 8 select shared ·
 *       9 amp mute
 */
#pragma once
#include "../core/Core.h"
#include "../modules/ZoneAudio.h"

NODE_IDENTITY(ROLE_ZONE_AUDIO, "zone_audio")

ZoneAudio audio(/* detect */ 6, /* select TV */ 7, /* select shared */ 8, /* mute */ 9);

Module* const NODE_MODULES[] = { &audio };
