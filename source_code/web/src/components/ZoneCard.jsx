import { FaCog, FaExclamationTriangle, FaInfoCircle, FaTint, FaSmog, FaWind, FaLock, FaFire } from "react-icons/fa";
import ThermoDial from "./ThermoDial";
import EnvironmentRow from "./EnvironmentRow";

const STEP = 1;
// Mirror thermostat.js's TARGET_*_F / SAFETY_*_F.
const TARGET_MIN = 60;
const TARGET_MAX = 75;
const SAFETY_MIN = 55;
const SAFETY_MAX = 85;

// Mirrors the server-side restriction in server/api/thermostat.js
// (isAuthorizedUser) — this is just UX (disable + explain instead of a
// control that silently 403s), the backend check is what actually enforces
// it, not this. Shared by both the damper balance slider and the manual
// force-heat toggle below — same one-person restriction, same reasoning.
const RESTRICTED_ALLOWED_EMAIL = "pete.buo@gmail.com";
function isRestrictedUser() {
  return (localStorage.getItem("email") || "").toLowerCase() === RESTRICTED_ALLOWED_EMAIL;
}

// "2h 15m" / "45m" — omits the hours segment entirely under an hour rather
// than showing "0h 45m".
function formatCountdown(untilIso) {
  const totalMinutes = Math.max(0, Math.round((new Date(untilIso).getTime() - Date.now()) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours === 0 ? `${minutes}m` : `${hours}h ${minutes}m`;
}

// Why a damper sits where it does — see thermostat.js Pass 2 and
// staticPressure.js (relief zones).
const ROLE_TEXT = {
  useful: "sharing airflow — it's past its target",
  relief: "pressure relief",
  blower: "held open while the blower finishes",
};

function damperText({ damperPercent, damperMoving, damperMovingTo, damperRole }) {
  if (damperMoving) {
    return damperPercent == null
      ? `re-syncing to ${damperMovingTo === 100 ? "fully open" : "closed"}…`
      : `${damperMoving} to ${damperMovingTo}%…`;
  }
  if (damperPercent == null) return "position unknown — re-syncs on its next move";
  const role = ROLE_TEXT[damperRole];
  return `${Math.round(damperPercent)}% open${role && damperPercent > 0 ? ` · ${role}` : ""}`;
}

// idleReason: set when this zone's equipment isn't currently being acted on
// at all (e.g. an air-handler-only zone while gas mode has handed control
// to the boiler, which can't serve or cool this room). The zone's own
// settings (target/schedule/on) still fully work while idle — they just
// take effect again once idle clears — so controls stay live, this only
// adds a visible explanation. onIdleAction, if given, renders a small
// button in that banner (e.g. a shortcut to the mode switch that would
// clear the idle state).
export default function ZoneCard({ zone, onStep, onToggle, onOpenSchedule, onBalanceChange, onForceHeat, idleReason, onIdleAction }) {
  const {
    id, label, on, target, currentTemp: current, calling, coolCalling,
    safety = "normal", overridden, overrideUntil, environment,
    damperPercent, damperMoving, damperMovingTo, damperKnown, damperRole,
    balancePercent, manualHeatActive, manualHeatUntil,
  } = zone;
  const inSafetyOverride = safety !== "normal";
  // Boiler zones (simple on/off valves) have no damper. An air-handler zone
  // whose position is unknown (power lost mid-move) still shows the row.
  const hasDamper = damperPercent != null || damperKnown === false;

  return (
    <div style={{
      background: inSafetyOverride
        ? "linear-gradient(160deg, var(--tint-danger) 0%, var(--bg-card) 60%)"
        : calling ? "linear-gradient(160deg, var(--tint-warning) 0%, var(--bg-card) 60%)"
        : coolCalling ? "linear-gradient(160deg, var(--tint-info) 0%, var(--bg-card) 60%)"
        : "var(--bg-card)",
      borderRadius: 16,
      border: idleReason
        ? "1px dashed var(--border)"
        : `1px solid ${inSafetyOverride ? "#fca5a5" : calling ? "#fed7aa" : coolCalling ? "#bfdbfe" : "var(--border)"}`,
      boxShadow: "0 1px 3px rgba(0,0,0,0.07)", padding: "1.25rem",
      display: "flex", flexDirection: "column", alignItems: "center", gap: 14,
      transition: "all 0.25s",
    }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%" }}>
        <span style={{ fontWeight: 700, color: "var(--text-primary)", fontSize: "1.02rem" }}>{label}</span>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <button onClick={() => onOpenSchedule(id)} aria-label={`${label} schedule`} style={{
            width: 30, height: 30, borderRadius: "50%", border: "none",
            background: "var(--bg-surface-alt)", color: "var(--text-muted)", display: "flex",
            alignItems: "center", justifyContent: "center", cursor: "pointer", fontSize: "0.8rem",
          }}>
            <FaCog />
          </button>
          <button onClick={() => onToggle(id, !on)} aria-label={`${label} ${on ? "on" : "off"}`} style={{
            padding: "0.3rem 0.75rem", borderRadius: 999, border: "none",
            fontWeight: 600, fontSize: "0.78rem", cursor: "pointer",
            background: on ? "#fb923c" : "var(--border)",
            color: on ? "white" : "var(--text-secondary)",
            boxShadow: on ? "0 4px 12px rgba(251,146,60,0.35)" : "none",
            transition: "all 0.2s",
          }}>
            {on ? "On" : "Off"}
          </button>
        </div>
      </div>

      {idleReason && (
        <div style={{
          display: "flex", alignItems: "center", gap: 8, width: "100%", flexWrap: "wrap",
          background: "var(--bg-surface-alt)", border: "1px solid var(--border)", borderRadius: 10,
          padding: "0.5rem 0.7rem", color: "var(--text-secondary)", fontSize: "0.78rem", fontWeight: 600,
        }}>
          <FaInfoCircle style={{ flexShrink: 0 }} />
          <span style={{ flex: 1 }}>{idleReason}</span>
          {onIdleAction && (
            <button onClick={onIdleAction.onClick} style={{
              padding: "0.25rem 0.6rem", borderRadius: 999, border: "none",
              background: "var(--accent)", color: "white", fontWeight: 700, fontSize: "0.72rem", cursor: "pointer",
            }}>
              {onIdleAction.label}
            </button>
          )}
        </div>
      )}

      <ThermoDial
        current={current}
        target={target}
        on={on}
        calling={calling}
        coolCalling={coolCalling}
        safety={safety}
        onStep={delta => onStep(id, Math.max(TARGET_MIN, Math.min(TARGET_MAX, target + delta * STEP)))}
        onCommit={value => onStep(id, Math.max(TARGET_MIN, Math.min(TARGET_MAX, value)))}
      />

      {environment && (
        <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 6 }}>
          {/* Humidity/VOC come from a BME680, which these HVAC zone nodes
              don't carry (only basement/attic do — see monitorZones.js) —
              only SCD41 (co2), so those rows are gated on a value having
              actually ever arrived rather than always rendering a
              permanently-empty "—" placeholder. Not a hardcoded per-zone
              assumption: if a zone's hardware ever changes, this just
              starts showing the row again on its own. */}
          {environment.humidity.value != null && (
            <EnvironmentRow icon={FaTint} label="Humidity" unit="%" precision={0}
              min={0} max={100} value={environment.humidity.value} status={environment.humidity.status} />
          )}
          {environment.voc.value != null && (
            <EnvironmentRow icon={FaSmog} label="VOC" unit="" precision={0}
              min={0} max={100} value={environment.voc.value} status={environment.voc.status} />
          )}
          <EnvironmentRow icon={FaWind} label="CO2" unit=" ppm" precision={0}
            min={400} max={3000} value={environment.co2.value} status={environment.co2.status} />
        </div>
      )}

      {hasDamper && (
        <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.72rem", color: "var(--text-muted)" }}>
            <span>Damper {damperText({ damperPercent, damperMoving, damperMovingTo, damperRole })}</span>
            <span style={{ display: "flex", alignItems: "center", gap: 4 }}>
              {!isRestrictedUser() && <FaLock size={9} title="Only pete.buo@gmail.com can change this" />}
              Balance {balancePercent ?? 100}%
            </span>
          </div>
          <input
            type="range" min={0} max={100} step={5}
            value={balancePercent ?? 100}
            disabled={!isRestrictedUser()}
            onChange={e => onBalanceChange(id, Number(e.target.value))}
            aria-label={`${label} damper balance`}
            title={isRestrictedUser() ? undefined : "Only pete.buo@gmail.com can change this"}
            style={{
              width: "100%", accentColor: "var(--accent)",
              opacity: isRestrictedUser() ? 1 : 0.5,
              cursor: isRestrictedUser() ? "pointer" : "not-allowed",
            }}
          />
        </div>
      )}

      {onForceHeat && (
        <div style={{ width: "100%", display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span style={{ display: "flex", alignItems: "center", gap: 4, fontSize: "0.72rem", color: "var(--text-muted)" }}>
              {!isRestrictedUser() && <FaLock size={9} title="Only pete.buo@gmail.com can force heat" />}
              <FaFire size={10} style={{ color: manualHeatActive ? "#dc2626" : undefined }} />
              Force heat
            </span>
            <button
              onClick={() => {
                // Only the "turn it on" direction is destructive enough to
                // guard — it overrides target/schedule and fires real
                // equipment, so a stray tap shouldn't be able to do that
                // silently. Turning it back off is always the safe
                // direction and needs no confirmation.
                if (!manualHeatActive && !window.confirm(
                  `Force heat ON for ${label}?\n\nThis ignores its target and schedule and runs continuously for up to 4 hours, then automatically turns back off.`
                )) return;
                onForceHeat(id, !manualHeatActive);
              }}
              disabled={!isRestrictedUser()}
              aria-label={`${label} force heat ${manualHeatActive ? "off" : "on"}`}
              title={isRestrictedUser() ? undefined : "Only pete.buo@gmail.com can force heat"}
              style={{
                padding: "0.3rem 0.75rem", borderRadius: 999, border: "none",
                fontWeight: 600, fontSize: "0.78rem",
                cursor: isRestrictedUser() ? "pointer" : "not-allowed",
                opacity: isRestrictedUser() ? 1 : 0.5,
                background: manualHeatActive ? "#dc2626" : "var(--border)",
                color: manualHeatActive ? "white" : "var(--text-secondary)",
                boxShadow: manualHeatActive ? "0 4px 12px rgba(220,38,38,0.35)" : "none",
                transition: "all 0.2s",
              }}
            >
              {manualHeatActive ? "Forcing On" : "Force On"}
            </button>
          </div>
          {manualHeatActive && manualHeatUntil && (
            <div style={{ fontSize: "0.72rem", color: "#b91c1c", fontWeight: 600 }}>
              Ignores target/schedule — auto-off in {formatCountdown(manualHeatUntil)}
            </div>
          )}
        </div>
      )}

      {on && overridden && overrideUntil && !inSafetyOverride && (
        <div style={{
          display: "flex", alignItems: "center", gap: 6, width: "100%",
          background: "var(--tint-info)", border: "1px solid #bfdbfe", borderRadius: 10,
          padding: "0.5rem 0.7rem", color: "#1d4ed8", fontSize: "0.78rem", fontWeight: 600,
        }}>
          Manual override until next schedule: {formatCountdown(overrideUntil)}
        </div>
      )}

      {inSafetyOverride && (
        <div style={{
          display: "flex", alignItems: "center", gap: 6, width: "100%",
          background: "var(--tint-danger)", border: "1px solid #fca5a5", borderRadius: 10,
          padding: "0.5rem 0.7rem", color: "#b91c1c", fontSize: "0.78rem", fontWeight: 700,
        }}>
          <FaExclamationTriangle />
          {safety === "below-min"
            ? `Below ${SAFETY_MIN}°F — forcing heat to prevent freezing, even though this zone is ${on ? "on" : "off"}.`
            : `Above ${SAFETY_MAX}°F — forcing cooling to prevent damage, even though this zone is ${on ? "on" : "off"}.`}
        </div>
      )}
    </div>
  );
}
