import { FaClock, FaExclamationTriangle } from "react-icons/fa";
import { formatTime } from "../utils";

// "Turns on at 4:39 PM", "Turns off tomorrow at 11:00 PM", "Turns on to 40% Mon at sunset (4:41 PM)".
function describeNext({ at, action, sun, level }) {
  const when = new Date(at);
  const startOfDay = d => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const days = Math.round((startOfDay(when) - startOfDay(new Date())) / 86400000);
  const day = days === 0 ? "" : days === 1 ? "tomorrow " : `${when.toLocaleDateString([], { weekday: "short" })} `;
  const to = level ? ` to ${level}%` : "";
  return `Turns ${action}${to} ${day}at ${sun ? `${sun} (${formatTime(at)})` : formatTime(at)}`;
}

function summary(schedule) {
  if (schedule === undefined) return "Loading schedule…";
  return schedule?.next ? describeNext(schedule.next) : "No schedule";
}

// The bottom strip of a plug or light card: what its schedule
// (server/services/deviceSchedules.js) will do next, the last scheduled
// switch that failed if any, and the button that opens the editor.
// `schedule` is undefined until schedules have loaded and null for a device
// without one; `onEdit` is null until they've loaded, so the editor never
// opens over a schedule it hasn't seen. Stays usable while the device is
// offline, so a schedule can be set up ahead of time.
export default function ScheduleStrip({ device, schedule, onEdit }) {
  const failure = schedule?.lastFailure;
  return (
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
          {summary(schedule)}
        </div>
      </div>
      <button onClick={() => onEdit(device)} disabled={!onEdit} style={{
        display: "flex", alignItems: "center", gap: 6, flexShrink: 0,
        padding: "0.4rem 0.7rem", borderRadius: 8, border: "1px solid var(--border)",
        background: "var(--bg-card)", color: "var(--text-secondary)",
        fontSize: "0.76rem", fontWeight: 600,
        cursor: onEdit ? "pointer" : "not-allowed", opacity: onEdit ? 1 : 0.55,
      }}>
        <FaClock size={11} /> Schedule
      </button>
    </div>
  );
}
