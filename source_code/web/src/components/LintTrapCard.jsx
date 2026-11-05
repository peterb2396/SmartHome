import { useState, useEffect, useCallback } from "react";
import { FaCheck } from "react-icons/fa";
import { getLaundry, setLaundryThreshold, resetLaundry } from "../api";

const POLL_MS = 30000;

// Dryer lint-trap reminder — see server/services/laundry.js. Counts
// finished dryer loads; at the threshold the laundry room light blinks red
// while the door is open. "Emptied" here does the same as the node's own
// reset button.
export default function LintTrapCard() {
  const [state, setState] = useState(null);
  const [thresholdText, setThresholdText] = useState(null); // typed text, committed on blur/Enter
  const [error, setError] = useState(null);

  const fetchState = useCallback(async () => {
    try {
      const { data } = await getLaundry();
      setState(data);
      setError(null);
    } catch (e) {
      setError(e.message || "Unable to reach the laundry service");
    }
  }, []);

  useEffect(() => {
    fetchState();
    const id = setInterval(fetchState, POLL_MS);
    return () => clearInterval(id);
  }, [fetchState]);

  async function apply(request) {
    try {
      const { data } = await request();
      setState(data.state);
      setError(null);
    } catch (e) {
      setError(e.response?.data?.error || e.message);
    }
  }

  function commitThreshold() {
    if (thresholdText === null) return;
    const n = Math.round(Number(thresholdText));
    setThresholdText(null);
    if (thresholdText.trim() === "" || !Number.isFinite(n) || n === state.lintThreshold) return;
    apply(() => setLaundryThreshold(Math.min(100, Math.max(1, n))));
  }

  if (!state) return null;

  const { dryerCompletions, lintThreshold, lintDue, node, dryerFound } = state;
  const lightStatus = !node.online ? "Laundry light offline"
    : node.doorOpen ? (lintDue ? "Door open — light blinking" : "Door open")
    : "Door closed";

  return (
    <div style={{
      display: "flex", flexWrap: "wrap", alignItems: "center", gap: 12,
      background: lintDue ? "#fef2f2" : "white",
      border: `1px solid ${lintDue ? "#fecaca" : "var(--border)"}`,
      borderRadius: 14, padding: "1rem 1.25rem", marginBottom: "1.25rem",
      boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
    }}>
      <div style={{ flex: "1 1 220px", minWidth: 0 }}>
        <p style={{ fontWeight: 600, color: "var(--text-primary)", margin: 0, fontSize: "0.95rem" }}>Dryer lint trap</p>
        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginTop: 4 }}>
          <span style={{
            fontSize: "0.8rem", fontWeight: lintDue ? 700 : 500, fontVariantNumeric: "tabular-nums",
            color: lintDue ? "#dc2626" : "var(--text-secondary)",
          }}>
            {lintDue ? "Due — " : ""}{dryerCompletions} of {lintThreshold} loads since emptied
          </span>
          <span style={{
            fontSize: "0.72rem", fontWeight: 600, color: "#475569",
            background: "var(--bg-surface-alt)", borderRadius: 999, padding: "0.15rem 0.55rem",
          }}>
            {lightStatus}
          </span>
        </div>
        {!dryerFound && (
          <p style={{ margin: "6px 0 0", fontSize: "0.75rem", color: "var(--text-muted)" }}>
            Dryer not found on SmartThings yet — loads aren't being counted.
          </p>
        )}
        {error && <p style={{ margin: "6px 0 0", fontSize: "0.75rem", color: "var(--danger)" }}>{error}</p>}
      </div>

      <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.8rem", color: "var(--text-secondary)" }}>
        Remind after
        <input
          type="number" inputMode="numeric" min={1} max={100}
          value={thresholdText ?? lintThreshold}
          onChange={e => setThresholdText(e.target.value)}
          onBlur={commitThreshold}
          onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }}
          style={{
            width: 56, padding: "0.4rem 0.5rem", textAlign: "center", fontSize: "0.85rem",
            background: "var(--bg-card)", border: "1px solid var(--border)", borderRadius: 8, outline: "none",
          }}
        />
        loads
      </label>

      <button onClick={() => apply(resetLaundry)} title="Lint trap emptied — reset the count" style={{
        display: "flex", alignItems: "center", gap: 6,
        background: "var(--accent)", color: "white", border: "none",
        borderRadius: 10, padding: "0.5rem 0.85rem", fontWeight: 600, fontSize: "0.82rem",
        cursor: "pointer", whiteSpace: "nowrap",
      }}>
        <FaCheck size={11} /> Emptied
      </button>
    </div>
  );
}
