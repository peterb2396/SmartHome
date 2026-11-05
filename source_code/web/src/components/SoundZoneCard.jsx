import { FaSpotify, FaTv, FaBell, FaPowerOff } from "react-icons/fa";
import SpotifyChannelSelect from "./SpotifyChannelSelect";

// What a zone's own audio hardware is CURRENTLY actually playing — decided
// locally by that hardware (fixed priority: override2 > override1 >
// spotify), reported back over RS485 purely for display. Read-only here;
// there is no control that sets this directly.
const ACTIVE_SOURCE = {
  off:       { label: "Off",               icon: FaPowerOff, color: "var(--text-muted)" },
  spotify:   { label: "Spotify",           icon: FaSpotify,  color: "#1DB954" },
  override1: { label: "TV",                icon: FaTv,       color: "var(--accent)" },
  override2: { label: "Priority Override", icon: FaBell,     color: "var(--danger)" },
};

// The only thing this card controls is which Spotify channel this zone is
// tuned to (or none) — the same pick as a wall dial's Spotify Channel
// screen. See server/services/sound.js's header for the full 3-tier
// priority design. There's no volume: zones pass audio through at line
// level, so it's set at the source (the Spotify app, a TV's own remote).
// A TV plugged into this zone's override input always works, whatever
// channel is picked here.
export default function SoundZoneCard({ zone, channels, onChannelChange }) {
  const { id, label, channelId, activeSource } = zone;
  const active = ACTIVE_SOURCE[activeSource] ?? ACTIVE_SOURCE.off;

  return (
    <div style={{
      background: activeSource !== "off"
        ? `linear-gradient(160deg, ${active.color}1a 0%, var(--bg-card) 60%)`
        : "var(--bg-card)",
      borderRadius: 16,
      border: `1px solid ${activeSource !== "off" ? `${active.color}55` : "var(--border)"}`,
      boxShadow: "0 1px 3px rgba(0,0,0,0.07)", padding: "1.25rem",
      display: "flex", flexDirection: "column", gap: 14,
      transition: "all 0.25s",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <span style={{ fontWeight: 700, color: "var(--text-primary)", fontSize: "1.02rem" }}>{label}</span>
        <span style={{
          display: "flex", alignItems: "center", gap: 6, padding: "0.25rem 0.6rem", borderRadius: 999,
          background: activeSource !== "off" ? `${active.color}22` : "var(--bg-surface-alt)",
          color: activeSource !== "off" ? active.color : "var(--text-muted)",
          fontSize: "0.72rem", fontWeight: 700,
        }}>
          <active.icon size={11} /> {active.label}
        </span>
      </div>

      <label style={{
        display: "flex", alignItems: "center", gap: 10,
        padding: "0.45rem 0.6rem 0.45rem 0.7rem", borderRadius: 10, background: "var(--bg-surface-alt)",
      }}>
        <span style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.82rem", fontWeight: 600, color: "var(--text-secondary)", whiteSpace: "nowrap" }}>
          <FaSpotify color={channelId != null ? "#1DB954" : "var(--text-muted)"} size={13} />
          Spotify channel
        </span>
        <SpotifyChannelSelect
          channels={channels}
          value={channelId}
          onChange={next => onChannelChange(id, next)}
          ariaLabel={`Spotify channel for ${label}`}
          style={{ flex: 1 }}
        />
      </label>
    </div>
  );
}
