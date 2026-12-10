import { useState } from "react";
import { FaTrash, FaPlus } from "react-icons/fa";
import { formatTime } from "../utils";

const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DAYS = [
  { value: 0, short: "S", label: "Sunday" },
  { value: 1, short: "M", label: "Monday" },
  { value: 2, short: "T", label: "Tuesday" },
  { value: 3, short: "W", label: "Wednesday" },
  { value: 4, short: "T", label: "Thursday" },
  { value: 5, short: "F", label: "Friday" },
  { value: 6, short: "S", label: "Saturday" },
];
const SUN_EVENTS = ["sunrise", "sunset"];
const LEVELS = [100, 90, 80, 70, 60, 50, 40, 30, 20, 10];
const FULL = 100;

// A new rule undoes the one above it — on at 6 PM, then off at 11 PM.
function newRule(previous, dimmable) {
  const action = previous?.action === "on" ? "off" : "on";
  return { action, at: action === "on" ? "18:00" : "23:00", days: ALL_DAYS, ...(dimmable && { level: FULL }) };
}

// Edits one plug's or light's schedule rules — see
// server/services/deviceSchedules.js for how they run. A dimmer's "Turn on"
// rules also set its brightness. Saves the whole list at once; removing
// every rule and saving clears the schedule.
export default function DeviceScheduleModal({ device, schedule, sunrise, sunset, maxRules, onClose, onSave }) {
  const dimmable = !!device.status?.components?.main?.switchLevel;
  const [rules, setRules] = useState((schedule?.rules || []).map(r => ({ ...r, days: [...r.days] })));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const sunLabel = { sunrise: `At sunrise (${formatTime(sunrise)} today)`, sunset: `At sunset (${formatTime(sunset)} today)` };
  const invalid = rules.some(r => !r.days.length || !r.at);
  const atLimit = rules.length >= maxRules;

  function updateRule(i, patch) {
    setRules(prev => prev.map((r, idx) => idx === i ? { ...r, ...patch } : r));
  }
  function toggleDay(i, day) {
    setRules(prev => prev.map((r, idx) => {
      if (idx !== i) return r;
      const days = r.days.includes(day) ? r.days.filter(d => d !== day) : [...r.days, day].sort((a, b) => a - b);
      return { ...r, days };
    }));
  }

  async function handleSave() {
    setSaving(true);
    setError(null);
    try {
      // A dimmer's "on" always carries the brightness shown for it.
      await onSave(device.deviceId, device.label, rules.map(r => (
        dimmable && r.action === "on" ? { ...r, level: r.level ?? FULL } : r
      )));
      onClose();
    } catch (e) {
      setError(e.message);
      setSaving(false);
    }
  }

  return (
    <div style={{
      position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)",
      display: "flex", alignItems: "center", justifyContent: "center",
      zIndex: 1000, padding: "1rem",
    }}>
      <div style={{
        background: "var(--bg-card)", borderRadius: 16, maxWidth: 560, width: "100%",
        boxShadow: "0 25px 50px rgba(0,0,0,0.2)", overflow: "hidden",
        maxHeight: "85vh", display: "flex", flexDirection: "column",
      }}>
        <div style={{
          background: "linear-gradient(135deg, var(--accent), var(--accent-dark))",
          padding: "1.25rem 1.5rem", display: "flex", justifyContent: "space-between", alignItems: "center",
        }}>
          <h2 style={{ color: "white", margin: 0, fontSize: "1.2rem", fontWeight: 700 }}>
            {device.label} — Schedule
          </h2>
          <button onClick={onClose} aria-label="Close" style={{
            background: "rgba(255,255,255,0.2)", border: "none", borderRadius: "50%",
            width: 30, height: 30, color: "white", cursor: "pointer", fontSize: "1.1rem",
          }}>×</button>
        </div>

        <div style={{ padding: "1.25rem 1.5rem", overflowY: "auto", flex: 1 }}>
          <p style={{ margin: "0 0 1rem", fontSize: "0.82rem", color: "var(--text-muted)" }}>
            Each rule switches {device.label} at its time. In between, it stays however it was left, so you can
            still switch it by hand.
          </p>

          {rules.length === 0 && (
            <p style={{ margin: "0 0 0.75rem", fontSize: "0.88rem", color: "var(--text-secondary)" }}>
              No rules yet — add one to switch it automatically.
            </p>
          )}

          {rules.map((r, i) => {
            const timing = SUN_EVENTS.includes(r.at) ? r.at : "time";
            return (
              <div key={r.id ?? `new-${i}`} style={{
                display: "flex", flexDirection: "column", gap: 10, marginBottom: 10,
                background: "var(--bg-surface)", border: "1px solid var(--border)", borderRadius: 10, padding: "0.75rem",
              }}>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
                  <select value={r.action} onChange={e => updateRule(i, { action: e.target.value })}
                    aria-label="What the rule does" style={{ ...inputStyle, flex: "1 1 110px" }}>
                    <option value="on">Turn on</option>
                    <option value="off">Turn off</option>
                  </select>
                  {dimmable && r.action === "on" && (
                    <select value={r.level ?? FULL} onChange={e => updateRule(i, { level: Number(e.target.value) })}
                      aria-label="Brightness" style={{ ...inputStyle, flex: "0 1 84px" }}>
                      {(LEVELS.includes(r.level ?? FULL) ? LEVELS : [...LEVELS, r.level].sort((a, b) => b - a))
                        .map(l => <option key={l} value={l}>{l}%</option>)}
                    </select>
                  )}
                  <select value={timing}
                    onChange={e => updateRule(i, { at: e.target.value === "time" ? (r.action === "on" ? "18:00" : "23:00") : e.target.value })}
                    aria-label="When" style={{ ...inputStyle, flex: "2 1 170px" }}>
                    <option value="time">At a set time</option>
                    <option value="sunrise">{sunLabel.sunrise}</option>
                    <option value="sunset">{sunLabel.sunset}</option>
                  </select>
                  {timing === "time" && (
                    <input type="time" value={r.at} onChange={e => updateRule(i, { at: e.target.value })}
                      aria-label="Time" style={{ ...inputStyle, flex: "1 1 120px" }} />
                  )}
                  <button onClick={() => setRules(prev => prev.filter((_, idx) => idx !== i))}
                    aria-label="Remove rule" title="Remove rule" style={{
                      background: "none", border: "none", color: "var(--danger)", cursor: "pointer",
                      fontSize: "0.9rem", padding: "0.4rem",
                    }}>
                    <FaTrash />
                  </button>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                  {DAYS.map(d => {
                    const selected = r.days.includes(d.value);
                    return (
                      <button key={d.value} type="button" onClick={() => toggleDay(i, d.value)}
                        aria-pressed={selected} aria-label={d.label} title={d.label} style={{
                          width: 32, height: 32, borderRadius: "50%", cursor: "pointer",
                          fontSize: "0.78rem", fontWeight: 700,
                          border: `1px solid ${selected ? "var(--accent)" : "var(--border)"}`,
                          background: selected ? "var(--accent)" : "var(--bg-card)",
                          color: selected ? "white" : "var(--text-secondary)",
                        }}>
                        {d.short}
                      </button>
                    );
                  })}
                  {!r.days.length && (
                    <span style={{ fontSize: "0.76rem", color: "var(--danger)", fontWeight: 600 }}>Pick at least one day</span>
                  )}
                </div>
              </div>
            );
          })}

          <button onClick={() => setRules(prev => [...prev, newRule(prev[prev.length - 1], dimmable)])} disabled={atLimit} style={{
            display: "flex", alignItems: "center", gap: 6, marginTop: 6,
            background: "var(--bg-surface)", border: "1px dashed #cbd5e1", color: "var(--text-secondary)",
            borderRadius: 10, padding: "0.6rem 1rem", fontWeight: 600, fontSize: "0.85rem",
            cursor: atLimit ? "not-allowed" : "pointer", opacity: atLimit ? 0.55 : 1,
          }}>
            <FaPlus size={12} /> {atLimit ? `Up to ${maxRules} rules` : "Add rule"}
          </button>
        </div>

        {error && (
          <p style={{ margin: 0, padding: "0.6rem 1.5rem", fontSize: "0.82rem", color: "var(--danger)", fontWeight: 600 }}>{error}</p>
        )}
        <div style={{ display: "flex", gap: "0.75rem", padding: "1rem 1.5rem", background: "var(--bg-surface)" }}>
          <button onClick={onClose} style={{ flex: 1, padding: "0.7rem", background: "var(--border)", color: "var(--text-primary)", border: "none", borderRadius: 10, fontWeight: 600, cursor: "pointer" }}>Cancel</button>
          <button onClick={handleSave} disabled={invalid || saving} style={{
            flex: 1, padding: "0.7rem", background: "var(--accent)", color: "white", border: "none", borderRadius: 10,
            fontWeight: 600, cursor: invalid || saving ? "not-allowed" : "pointer", opacity: invalid || saving ? 0.55 : 1,
          }}>
            {saving ? "Saving…" : "Save Schedule"}
          </button>
        </div>
      </div>
    </div>
  );
}

const inputStyle = {
  padding: "0.5rem 0.6rem", background: "var(--bg-card)", color: "var(--text-primary)",
  border: "1px solid var(--border)", borderRadius: 8, fontSize: "0.85rem",
  outline: "none", boxSizing: "border-box", minWidth: 0,
};
