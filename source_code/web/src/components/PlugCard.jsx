import { FaPlug, FaPowerOff, FaClock, FaExclamationTriangle } from "react-icons/fa";
import { formatTime } from "../utils";

// "Turns on at 4:39 PM", "Turns off tomorrow at 11:00 PM", "Turns on Mon at sunset (4:41 PM)".
function describeNext({ at, action, sun }) {
  const when = new Date(at);
  const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((startOfDay(when) - startOfDay(new Date())) / 86400000);
  const day = days === 0 ? "" : days === 1 ? "tomorrow " : `${when.toLocaleDateString([], { weekday: "short" })} `;
  return `Turns ${action} ${day}at ${sun ? `${sun} (${formatTime(at)})` : formatTime(at)}`;
}

function scheduleSummary(schedule) {
  if (schedule === undefined) return "Loading schedule…";
  return schedule?.next ? describeNext(schedule.next) : "No schedule";
}

// One SmartThings smart plug: tap to switch it, plus a strip showing what
// its schedule (server/services/plugSchedules.js) will do next and the
// last scheduled switch that failed, if any. `schedule` is undefined until
// schedules have loaded and null for a plug without one; `onEditSchedule`
// is null until they've loaded, so the editor never opens over a schedule
// it hasn't seen.
export default function PlugCard({ device, schedule, onToggle, onEditSchedule }) {
  const main      = device.status?.components?.main || {};
  const isOn      = main.switch?.switch?.value === "on";
  const isOffline = main.healthCheck?.["DeviceWatch-DeviceStatus"]?.value === "offline";
  const failure   = schedule?.lastFailure;

  return (
    <div style={{
      background: isOn ? "linear-gradient(135deg, var(--tint-info), var(--bg-card))" : "var(--bg-card)",
      borderRadius: 14, border: `1px solid ${isOn ? "#bfdbfe" : "var(--border)"}`,
      boxShadow: "0 1px 3px rgba(0,0,0,0.07)", padding: "1.25rem",
      display: "flex", flexDirection: "column", gap: 12,
    }}>
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12,
        opacity: isOffline ? 0.55 : 1,
      }}>
        <div style={{ display: "flex", alignItems: "center", gap: "0.75rem", minWidth: 0 }}>
          <div style={{
            width: 44, height: 44, flexShrink: 0, borderRadius: 10, display: "flex",
            alignItems: "center", justifyContent: "center", fontSize: "1.1rem",
            background: isOn ? "var(--accent)" : "var(--bg-surface-alt)", color: isOn ? "white" : "#9ca3af",
            boxShadow: isOn ? "0 6px 16px rgba(59,130,246,0.3)" : "none",
          }}>
            <FaPlug />
          </div>
          <div style={{ minWidth: 0 }}>
            <p style={{ fontWeight: 600, color: "var(--text-primary)", margin: 0, fontSize: "0.9rem" }}>{device.label}</p>
            <p style={{ color: "var(--text-muted)", fontSize: "0.78rem", margin: 0 }}>
              {isOffline ? "Offline" : isOn ? "Active" : "Inactive"}
            </p>
          </div>
        </div>
        <button
          disabled={isOffline}
          onClick={() => onToggle(device.deviceId, !isOn)}
          aria-label={`Turn ${device.label} ${isOn ? "off" : "on"}`}
          style={{
            width: 42, height: 42, flexShrink: 0, borderRadius: 10, border: "none",
            cursor: isOffline ? "not-allowed" : "pointer",
            background: isOn ? "var(--success)" : "var(--danger)", color: "white",
            display: "flex", alignItems: "center", justifyContent: "center",
            boxShadow: `0 4px 12px ${isOn ? "rgba(16,185,129,0.3)" : "rgba(239,68,68,0.3)"}`,
            transition: "all 0.2s",
          }}>
          <FaPowerOff />
        </button>
      </div>

      {/* Schedule strip — stays usable while the plug is offline, so a schedule can be set up ahead of time. */}
      <div style={{
        display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
        borderTop: "1px solid var(--border)", paddingTop: 10,
      }}>
        <div style={{ minWidth: 0, fontSize: "0.76rem", lineHeight: 1.35 }}>
          {failure && (
            <div title={failure.message} style={{
              color: "var(--danger)", fontWeight: 600, display: "flex", alignItems: "center", gap: 5,
              whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
            }}>
              <FaExclamationTriangle size={10} style={{ flexShrink: 0 }} />
              Couldn't turn {failure.action} at {formatTime(failure.at)}
            </div>
          )}
          <div style={{ color: schedule?.next ? "var(--text-secondary)" : "var(--text-muted)" }}>
            {scheduleSummary(schedule)}
          </div>
        </div>
        <button onClick={() => onEditSchedule(device)} disabled={!onEditSchedule} style={{
          display: "flex", alignItems: "center", gap: 6, flexShrink: 0,
          padding: "0.4rem 0.7rem", borderRadius: 8, border: "1px solid var(--border)",
          background: "var(--bg-card)", color: "var(--text-secondary)",
          fontSize: "0.76rem", fontWeight: 600,
          cursor: onEditSchedule ? "pointer" : "not-allowed", opacity: onEditSchedule ? 1 : 0.55,
        }}>
          <FaClock size={11} /> Schedule
        </button>
      </div>
    </div>
  );
}
