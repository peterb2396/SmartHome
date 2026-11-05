import { useState } from "react";
import { FaSpotify, FaPlus, FaTrash, FaPencilAlt, FaCheck, FaTimes } from "react-icons/fa";

// Add/rename/remove Spotify channels — each one is its own librespot
// instance, so it appears by name as a speaker in the Spotify app (see
// server/services/spotify.js). `spotify` is that service's per-channel
// state (running/playing); zone membership comes from sound.js.
export default function SpotifyChannels({ channels, spotify, zones, limits, onAdd, onRename, onRemove }) {
  const [newName, setNewName] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editName, setEditName] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [error, setError] = useState(null);

  const statusById = new Map((spotify?.channels ?? []).map(c => [c.id, c]));
  const zoneLabel = new Map(zones.map(z => [z.id, z.label]));
  const atLimit = channels.length >= limits.maxChannels;

  async function run(action) {
    setError(null);
    try {
      await action();
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    }
  }

  async function handleAdd(e) {
    e.preventDefault();
    if (await run(() => onAdd(newName))) setNewName("");
  }

  async function handleRename(id) {
    if (await run(() => onRename(id, editName))) setEditingId(null);
  }

  return (
    <div style={{
      background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 14,
      padding: "1rem 1.1rem", marginBottom: "1.75rem", display: "flex", flexDirection: "column", gap: 10,
    }}>
      <div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, color: "var(--text-primary)" }}>
          <FaSpotify color="#1DB954" /> Spotify channels
        </div>
        <p style={{ margin: "4px 0 0", fontSize: "0.78rem", color: "var(--text-muted)" }}>
          Each channel shows up by name as a speaker in the Spotify app and plays in every zone tuned to it.
          A Spotify account plays to one speaker at a time, so two channels playing at once need two accounts
          (e.g. Family plan members).
        </p>
      </div>

      {spotify?.binaryMissing && (
        <div style={{ fontSize: "0.8rem", fontWeight: 600, color: "#9a3412", background: "var(--tint-warning)", borderRadius: 8, padding: "0.5rem 0.75rem" }}>
          librespot isn't installed on the Pi, so no channel is visible in Spotify yet.
        </div>
      )}

      {channels.length === 0 && (
        <p style={{ margin: 0, fontSize: "0.85rem", color: "var(--text-muted)" }}>No channels yet — add one below.</p>
      )}

      {channels.map(c => {
        const status = statusById.get(c.id);
        const state = status?.playing ? "Playing" : status?.running ? "Idle" : "Not running";
        const stateColor = status?.playing ? "#1DB954" : status?.running ? "var(--text-secondary)" : "var(--text-muted)";
        const editing = editingId === c.id;
        return (
          <div key={c.id} style={{
            display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10,
            background: "var(--bg-surface-alt)", borderRadius: 10, padding: "0.55rem 0.7rem",
          }}>
            <div style={{ flex: "1 1 180px", minWidth: 0 }}>
              {editing ? (
                <input
                  autoFocus value={editName} maxLength={limits.maxChannelNameLen}
                  onChange={e => setEditName(e.target.value)}
                  onKeyDown={e => { if (e.key === "Enter") handleRename(c.id); if (e.key === "Escape") setEditingId(null); }}
                  aria-label={`New name for ${c.name}`}
                  style={inputStyle}
                />
              ) : (
                <div style={{ fontWeight: 700, fontSize: "0.9rem", color: "var(--text-primary)" }}>{c.name}</div>
              )}
              <div style={{ fontSize: "0.75rem", color: "var(--text-muted)", marginTop: 2 }}>
                <span style={{ color: stateColor, fontWeight: 600 }}>{state}</span>
                {" · "}
                {c.zoneIds.length ? c.zoneIds.map(id => zoneLabel.get(id) ?? id).join(", ") : "No zones"}
              </div>
            </div>

            {editing ? (
              <div style={{ display: "flex", gap: 6 }}>
                <button onClick={() => handleRename(c.id)} title="Save name" style={iconButton("var(--accent)", "white")}><FaCheck size={11} /></button>
                <button onClick={() => setEditingId(null)} title="Cancel" style={iconButton("var(--bg-card)", "var(--text-secondary)")}><FaTimes size={11} /></button>
              </div>
            ) : confirmDeleteId === c.id ? (
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <span style={{ fontSize: "0.75rem", color: "var(--text-secondary)" }}>
                  {c.zoneIds.length ? `Remove? Its ${c.zoneIds.length} zone${c.zoneIds.length === 1 ? "" : "s"} go to None.` : "Remove?"}
                </span>
                <button onClick={() => run(() => onRemove(c.id)).then(() => setConfirmDeleteId(null))} style={textButton("var(--danger)", "white")}>Remove</button>
                <button onClick={() => setConfirmDeleteId(null)} style={textButton("var(--bg-card)", "var(--text-secondary)")}>Keep</button>
              </div>
            ) : (
              <div style={{ display: "flex", gap: 6 }}>
                <button onClick={() => { setEditingId(c.id); setEditName(c.name); setConfirmDeleteId(null); }} title={`Rename ${c.name}`} style={iconButton("var(--bg-card)", "var(--text-secondary)")}><FaPencilAlt size={11} /></button>
                <button onClick={() => { setConfirmDeleteId(c.id); setEditingId(null); }} title={`Remove ${c.name}`} style={iconButton("var(--bg-card)", "var(--danger)")}><FaTrash size={11} /></button>
              </div>
            )}
          </div>
        );
      })}

      <form onSubmit={handleAdd} style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input
          value={newName} maxLength={limits.maxChannelNameLen} disabled={atLimit}
          onChange={e => setNewName(e.target.value)}
          placeholder={atLimit ? `Up to ${limits.maxChannels} channels` : "New channel name, e.g. Kitchen Party"}
          aria-label="New channel name"
          style={{ ...inputStyle, flex: "1 1 200px" }}
        />
        <button type="submit" disabled={atLimit || !newName.trim()} style={{
          display: "flex", alignItems: "center", gap: 6,
          ...textButton("var(--accent)", "white"),
          opacity: atLimit || !newName.trim() ? 0.55 : 1,
        }}>
          <FaPlus size={11} /> Add channel
        </button>
      </form>

      {error && <p style={{ margin: 0, fontSize: "0.8rem", color: "var(--danger)" }}>{error}</p>}
    </div>
  );
}

const inputStyle = {
  width: "100%", boxSizing: "border-box", padding: "0.45rem 0.65rem", fontSize: "0.85rem",
  background: "var(--bg-card)", color: "var(--text-primary)", border: "1px solid var(--border)", borderRadius: 8,
};

function iconButton(background, color) {
  return {
    width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center",
    background, color, border: "1px solid var(--border)", borderRadius: 8, cursor: "pointer",
  };
}

function textButton(background, color) {
  return {
    padding: "0.45rem 0.8rem", background, color, border: "none", borderRadius: 8,
    fontWeight: 600, fontSize: "0.8rem", cursor: "pointer", whiteSpace: "nowrap",
  };
}
