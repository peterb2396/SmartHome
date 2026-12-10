import { FaPlug, FaPowerOff } from "react-icons/fa";

// One SmartThings smart plug: tap to switch it. `children` (the Lights
// page's ScheduleStrip) goes along the bottom.
export default function PlugCard({ device, onToggle, children }) {
  const main      = device.status?.components?.main || {};
  const isOn      = main.switch?.switch?.value === "on";
  const isOffline = main.healthCheck?.["DeviceWatch-DeviceStatus"]?.value === "offline";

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

      {children}
    </div>
  );
}
