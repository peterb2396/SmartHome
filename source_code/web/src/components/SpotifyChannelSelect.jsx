// None + every Spotify channel. `mixed` (a location whose zones disagree)
// shows a placeholder until something is picked. Same choice a wall dial's
// Spotify Channel screen offers — see server/services/sound.js.
export default function SpotifyChannelSelect({ channels, value, mixed = false, onChange, ariaLabel, style }) {
  return (
    <select
      value={mixed ? "mixed" : (value ?? "")}
      onChange={e => onChange(e.target.value === "" ? null : Number(e.target.value))}
      aria-label={ariaLabel}
      style={{
        padding: "0.4rem 0.55rem", borderRadius: 8, fontSize: "0.82rem", fontWeight: 600,
        background: "var(--bg-card)", color: "var(--text-primary)", border: "1px solid var(--border)",
        minWidth: 0, ...style,
      }}
    >
      {mixed && <option value="mixed" disabled>Mixed</option>}
      <option value="">None</option>
      {channels.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
    </select>
  );
}
