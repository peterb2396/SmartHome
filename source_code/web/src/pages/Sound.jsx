import { FaExclamationTriangle } from "react-icons/fa";
import { useSound } from "../hooks/useSound";
import SoundZoneCard from "../components/SoundZoneCard";
import SpotifyChannels from "../components/SpotifyChannels";
import SpotifyChannelSelect from "../components/SpotifyChannelSelect";
import Spinner from "../components/Spinner";
import PageHeader from "../components/PageHeader";
import { CONTAINER_WIDE, GRID_COMPACT, pageContainerStyle } from "../styles/tokens";

// Each zone's own audio hardware decides locally which of its 3 inputs is
// audible — Spotify (lowest priority), a wired override input like a TV
// (mid), and a reserved second override input for a future Pi-triggered
// "force audio everywhere" alarm feed (highest) — see
// server/services/sound.js's header for the full design. This page only
// ever picks each zone's Spotify channel (the lowest tier) — the same pick
// a wall dial's Spotify Channel screen makes — and manages the channels
// themselves; a TV plugged into a zone always works regardless of anything
// set here. No volume controls: zones pass audio through at line level,
// so loudness is set at the source.
export default function Sound() {
  const { state, loading, setZoneChannel, setLocationChannel, addChannel, renameChannel, removeChannel } = useSound();

  if (loading) return <Spinner message="Loading sound..." />;
  if (!state) return null;

  return (
    <div style={pageContainerStyle(CONTAINER_WIDE)}>
      <PageHeader title="Music Zones" subtitle="Pick a Spotify channel for each zone, or None. Volume is set at the source — the Spotify app for music, a TV's own remote for the TV — and a TV plugged into a zone always wins locally." />

      <div style={{
        display: "flex", alignItems: "center", gap: 8, marginBottom: "1.25rem",
        background: "var(--tint-warning)", border: "1px solid #fed7aa", borderRadius: 10,
        padding: "0.65rem 1rem", color: "#9a3412", fontSize: "0.85rem", fontWeight: 600,
      }}>
        <FaExclamationTriangle />
        No zone amp hardware is wired up yet — channels and picks here are fully real and saved, and each
        zone's "Now Playing" badge will reflect real hardware-detected status once it is.
      </div>

      <SpotifyChannels
        channels={state.channels}
        spotify={state.spotify}
        zones={state.zones}
        limits={state.limits}
        onAdd={addChannel}
        onRename={renameChannel}
        onRemove={removeChannel}
      />

      {state.locations.map(loc => {
        const zonesHere = state.zones.filter(z => z.location === loc.id);
        if (zonesHere.length === 0) return null;
        return (
          <div key={loc.id} style={{ marginBottom: "1.75rem" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap", margin: "0 0 0.85rem" }}>
              <h3 style={{
                margin: 0, fontSize: "0.95rem", fontWeight: 700,
                color: "var(--text-primary)", textTransform: "uppercase", letterSpacing: "0.03em",
              }}>
                {loc.label}
              </h3>
              {/* Every zone in this location at once — shows Mixed when they disagree. */}
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.8rem", fontWeight: 600, color: "var(--text-secondary)" }}>
                All {loc.label.toLowerCase()} zones
                <SpotifyChannelSelect
                  channels={state.channels}
                  value={loc.channelId}
                  mixed={loc.mixed}
                  onChange={channelId => setLocationChannel(loc.id, channelId)}
                  ariaLabel={`Spotify channel for every ${loc.label} zone`}
                />
              </label>
            </div>
            <div style={{
              display: "grid", gridTemplateColumns: `repeat(auto-fill, minmax(${GRID_COMPACT}px, 1fr))`,
              gap: "1.25rem",
            }}>
              {zonesHere.map(zone => (
                <SoundZoneCard
                  key={zone.id}
                  zone={zone}
                  channels={state.channels}
                  onChannelChange={setZoneChannel}
                />
              ))}
            </div>
          </div>
        );
      })}
    </div>
  );
}
