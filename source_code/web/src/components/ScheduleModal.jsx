import { useState } from "react";
import { FaTrash, FaPlus } from "react-icons/fa";

// Mirror thermostat.js's TARGET_MIN_F/TARGET_MAX_F (the server re-clamps on save).
const TARGET_MIN = 60;
const TARGET_MAX = 75;

// Typed text lives in `targetText` and is only clamped on blur, step, or
// save — clamping every keystroke turned the "7" of "72" into 60 (then
// "602" into 75), so typing could only ever land on the two limits.
// Unparseable text falls back to the block's last committed target.
function clampTarget(text, fallback) {
  const n = parseFloat(text);
  return Number.isFinite(n) ? Math.min(TARGET_MAX, Math.max(TARGET_MIN, n)) : fallback;
}

const DAY_OPTIONS = [
  { value: "all", label: "Every day" },
  { value: 0, label: "Sunday" },
  { value: 1, label: "Monday" },
  { value: 2, label: "Tuesday" },
  { value: 3, label: "Wednesday" },
  { value: 4, label: "Thursday" },
  { value: 5, label: "Friday" },
  { value: 6, label: "Saturday" },
];

export default function ScheduleModal({ zone, onClose, onSave }) {
  const [blocks, setBlocks] = useState(
    (zone.schedule || []).map(b => ({ ...b }))
  );

  function addBlock() {
    setBlocks(prev => [...prev, { day: "all", start: "07:00", end: "22:00", target: zone.target ?? 68 }]);
  }
  function updateBlock(i, patch) {
    setBlocks(prev => prev.map((b, idx) => idx === i ? { ...b, ...patch } : b));
  }
  function removeBlock(i) {
    setBlocks(prev => prev.filter((_, idx) => idx !== i));
  }
  function commitTarget(i, delta = 0) {
    setBlocks(prev => prev.map((b, idx) => {
      if (idx !== i) return b;
      const typed = clampTarget(b.targetText, b.target);
      return { ...b, target: clampTarget(typed + delta, typed), targetText: undefined };
    }));
  }
  function handleSave() {
    // Also commits a field still being typed in — tapping Save on iOS
    // doesn't blur the input first.
    onSave(zone.id, blocks.map(({ targetText, ...b }) => ({ ...b, target: clampTarget(targetText, b.target) })));
    onClose();
  }

  return (
    <div style={{
      position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)",
      display: "flex", alignItems: "center", justifyContent: "center",
      zIndex: 1000, padding: "1rem",
    }}>
      <div style={{
        background: "var(--bg-card)", borderRadius: 16, maxWidth: 640, width: "100%",
        boxShadow: "0 25px 50px rgba(0,0,0,0.2)", overflow: "hidden",
        maxHeight: "85vh", display: "flex", flexDirection: "column",
      }}>
        <style>{`
          @media (max-width: 560px) {
            .schedule-block-row { flex-wrap: wrap; }
            .schedule-block-row select { flex-basis: 100% !important; }
            .schedule-target-input { flex: 0 0 64px !important; min-width: 64px !important; }
          }
          /* Mobile browsers never draw number spinners, so the -/+ buttons
             replace them everywhere instead of doubling up on desktop. */
          .schedule-target-input { -moz-appearance: textfield; appearance: textfield; }
          .schedule-target-input::-webkit-inner-spin-button,
          .schedule-target-input::-webkit-outer-spin-button { -webkit-appearance: none; margin: 0; }
        `}</style>
        <div style={{
          background: "linear-gradient(135deg, var(--accent), var(--accent-dark))",
          padding: "1.25rem 1.5rem", display: "flex", justifyContent: "space-between", alignItems: "center",
        }}>
          <h2 style={{ color: "white", margin: 0, fontSize: "1.2rem", fontWeight: 700 }}>
            {zone.label} — Schedule
          </h2>
          <button onClick={onClose} style={{
            background: "rgba(255,255,255,0.2)", border: "none", borderRadius: "50%",
            width: 30, height: 30, color: "white", cursor: "pointer", fontSize: "1.1rem",
          }}>×</button>
        </div>

        <div style={{ padding: "1.5rem", overflowY: "auto", flex: 1 }}>
          {blocks.map((b, i) => (
            <div key={i} className="schedule-block-row" style={{
              display: "flex", gap: 8, alignItems: "center", marginBottom: 10,
              background: "var(--bg-surface)", border: "1px solid var(--border)", borderRadius: 10, padding: "0.6rem",
            }}>
              <select value={b.day} onChange={e => updateBlock(i, { day: e.target.value === "all" ? "all" : Number(e.target.value) })}
                style={{ ...selectStyle, flex: "1.3" }}>
                {DAY_OPTIONS.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}
              </select>
              <input type="time" value={b.start} onChange={e => updateBlock(i, { start: e.target.value })} style={{ ...inputStyle, flex: "1.2", minWidth: 118 }} />
              <span style={{ color: "var(--text-muted)" }}>–</span>
              <input type="time" value={b.end} onChange={e => updateBlock(i, { end: e.target.value })} style={{ ...inputStyle, flex: "1.2", minWidth: 118 }} />
              <div style={{ display: "flex", alignItems: "center", gap: 4, flex: "0 0 auto" }}>
                <button type="button" aria-label="Lower target" onClick={() => commitTarget(i, -1)}
                  disabled={clampTarget(b.targetText, b.target) <= TARGET_MIN} style={stepButtonStyle}>−</button>
                <input type="number" inputMode="numeric" min={TARGET_MIN} max={TARGET_MAX} className="schedule-target-input"
                  value={b.targetText ?? b.target}
                  onChange={e => updateBlock(i, { targetText: e.target.value })}
                  onBlur={() => commitTarget(i)}
                  onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
                  style={{ ...inputStyle, flex: "0 0 56px", minWidth: 56, textAlign: "center" }} />
                <button type="button" aria-label="Raise target" onClick={() => commitTarget(i, 1)}
                  disabled={clampTarget(b.targetText, b.target) >= TARGET_MAX} style={stepButtonStyle}>+</button>
              </div>
              <span style={{ color: "var(--text-muted)", fontSize: "0.8rem" }}>°F</span>
              <button onClick={() => removeBlock(i)} style={{
                background: "none", border: "none", color: "var(--danger)", cursor: "pointer", fontSize: "0.9rem",
              }}>
                <FaTrash />
              </button>
            </div>
          ))}

          <button onClick={addBlock} style={{
            display: "flex", alignItems: "center", gap: 6, marginTop: 6,
            background: "var(--bg-surface)", border: "1px dashed #cbd5e1", color: "#475569",
            borderRadius: 10, padding: "0.6rem 1rem", fontWeight: 600, fontSize: "0.85rem", cursor: "pointer",
          }}>
            <FaPlus size={12} /> Add block
          </button>
        </div>

        <div style={{ display: "flex", gap: "0.75rem", padding: "1rem 1.5rem", background: "var(--bg-surface)" }}>
          <button onClick={onClose} style={{ flex: 1, padding: "0.7rem", background: "var(--border)", border: "none", borderRadius: 10, fontWeight: 600, cursor: "pointer" }}>Cancel</button>
          <button onClick={handleSave} style={{ flex: 1, padding: "0.7rem", background: "var(--accent)", color: "white", border: "none", borderRadius: 10, fontWeight: 600, cursor: "pointer" }}>Save Schedule</button>
        </div>
      </div>
    </div>
  );
}

const inputStyle = {
  padding: "0.5rem 0.6rem", background: "var(--bg-card)",
  border: "1px solid var(--border)", borderRadius: 8, fontSize: "0.85rem",
  outline: "none", boxSizing: "border-box", minWidth: 0,
};
const selectStyle = { ...inputStyle };
const stepButtonStyle = {
  flex: "0 0 32px", width: 32, height: 32, padding: 0,
  background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 8,
  color: "var(--text-primary)", fontSize: "1rem", fontWeight: 700, lineHeight: 1, cursor: "pointer",
};
