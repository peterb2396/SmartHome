import { useState } from "react";
import { FaCog, FaExclamationTriangle } from "react-icons/fa";
import { useStaticPressure } from "../hooks/useStaticPressure";
import { card } from "../styles/tokens";

// Duct static pressure, the autopilot's fan step, and the filter gauge —
// see server/services/staticPressure.js for what every number means.
// Nothing here needs pressing in normal use: the baseline is learned from
// calls with every zone open, and a filter change is spotted from the drop.
// Step colors match the printed guide (Low pink, Medium green, Turbo purple).
const STEP_COLOR = { Low: "#ee7fac", Medium: "#008a17", Turbo: "#6a4ce2" };
const STEP_TEXT = { Low: "#3b0a1f", Medium: "#ffffff", Turbo: "#ffffff" };
const STEPS = ["Low", "Medium", "Turbo"];
const MODES = [
  { id: "off", label: "Off", hint: "Original 20-minute Y2 timer" },
  { id: "auto", label: "Auto", hint: "Picks the step from duct pressure" },
];

const shortDate = ms => new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });

const fmt = (v, d = 2) => (typeof v === "number" ? `${v.toFixed(d)}″` : "—");

function Tile({ title, children, tint }) {
  return (
    <div style={{
      ...card, padding: "0.9rem 1rem", minWidth: 0,
      background: tint || "var(--bg-card)",
    }}>
      <div style={{ fontSize: "0.68rem", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--text-muted)" }}>
        {title}
      </div>
      {children}
    </div>
  );
}

function TespBar({ value, limit }) {
  const max = 1.0;
  const x = v => `${Math.min(100, Math.max(0, (v / max) * 100))}%`;
  return (
    <div style={{ position: "relative", height: 26, marginTop: 8 }}>
      <div style={{ position: "absolute", top: 6, left: 0, right: 0, height: 10, borderRadius: 5, overflow: "hidden", display: "flex" }}>
        <div style={{ width: x(0.5), background: "var(--success)", opacity: 0.55 }} />
        <div style={{ width: `calc(${x(limit)} - ${x(0.5)})`, background: "var(--warning)", opacity: 0.6 }} />
        <div style={{ flex: 1, background: "var(--danger)", opacity: 0.5 }} />
      </div>
      {typeof value === "number" && (
        <div style={{ position: "absolute", top: 0, left: x(value), width: 3, height: 22, marginLeft: -1.5, borderRadius: 2, background: "var(--text-primary)" }} />
      )}
    </div>
  );
}

function FilterGauge({ pct }) {
  const W = 180, H = 104, cx = W / 2, cy = H - 10, r = 72;
  const pt = p => {
    const a = Math.PI * (1 - Math.min(100, Math.max(0, p)) / 100);
    return [cx + r * Math.cos(a), cy - r * Math.sin(a)];
  };
  const arc = (p0, p1, color, w) => {
    const [x0, y0] = pt(p0), [x1, y1] = pt(p1);
    return <path d={`M${x0} ${y0} A ${r} ${r} 0 0 1 ${x1} ${y1}`} fill="none" stroke={color} strokeWidth={w} />;
  };
  const has = typeof pct === "number";
  const [mx, my] = pt(has ? pct : 0);
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" style={{ maxWidth: 200, display: "block", margin: "4px auto 0" }}>
      {arc(0, 60, "var(--success)", 14)}
      {arc(60, 90, "var(--warning)", 14)}
      {arc(90, 100, "var(--danger)", 14)}
      {has && arc(0, Math.max(0.5, Math.min(100, pct)), "var(--text-primary)", 4)}
      {has && <circle cx={mx} cy={my} r={6} fill="var(--text-primary)" stroke="var(--bg-card)" strokeWidth={2} />}
      <text x={cx} y={cy - 18} textAnchor="middle" fontSize="24" fontWeight="800" fill="var(--text-primary)">
        {has ? `${Math.round(pct)}%` : "—"}
      </text>
      <text x={cx} y={cy - 2} textAnchor="middle" fontSize="10" fill="var(--text-secondary)">used</text>
    </svg>
  );
}

function FilterTrend({ days }) {
  const pts = days.filter(d => typeof d.filterPct === "number").slice(-120);
  if (pts.length < 2) return null;
  const W = 300, H = 60, pad = 4;
  const maxY = Math.max(110, ...pts.map(p => p.filterPct));
  const x = i => pad + (i / (pts.length - 1)) * (W - 2 * pad);
  const y = v => H - pad - (v / maxY) * (H - 2 * pad);
  // A new line starts at each detected filter change (no steep drop drawn).
  const segments = [];
  pts.forEach((p, i) => {
    if (i === 0 || p.filterChanged) segments.push([]);
    segments[segments.length - 1].push({ ...p, i });
  });
  return (
    <svg viewBox={`0 0 ${W} ${H}`} width="100%" height={H} preserveAspectRatio="none" style={{ display: "block", marginTop: 6 }}>
      <line x1={pad} x2={W - pad} y1={y(100)} y2={y(100)} stroke="var(--danger)" strokeDasharray="4 3" strokeWidth={1} />
      {pts.map((p, i) => p.filterChanged && (
        <line key={p.day} x1={x(i)} x2={x(i)} y1={pad} y2={H - pad} stroke="var(--success)" strokeWidth={2} strokeDasharray="3 2" vectorEffect="non-scaling-stroke">
          <title>New filter detected {p.day}</title>
        </line>
      ))}
      {segments.map(seg => (
        <polyline key={seg[0].i} points={seg.map(p => `${x(p.i)},${y(p.filterPct)}`).join(" ")} fill="none" stroke="var(--text-primary)" strokeWidth={2} vectorEffect="non-scaling-stroke">
          <title>Filter % by day</title>
        </polyline>
      ))}
    </svg>
  );
}

// The order things happen in when the ducts are too tight — see
// staticPressure.js "Too tight even on the lowest step". Lit = in use now.
function ReliefLines({ state }) {
  const { relief, running, mode, step } = state;
  const useful = relief.zones.filter(z => z.kind === "useful");
  const capped = relief.zones.filter(z => z.kind === "relief");
  const auto = mode === "auto";
  const lines = [
    { title: "Fan steps down", sub: running && step ? `On ${step}` : "Always first", lit: auto && running },
    { title: "Warm zones open", sub: useful.length ? useful.map(z => z.label).join(", ") : "Zones already past target", lit: useful.length > 0 },
    { title: `Relief zones ≤ ${relief.maxPercent}%`,
      sub: capped.length ? capped.map(z => `${z.label} ${z.percent}%`).join(", ") : relief.maxPercent > 0 ? "Fewest, smallest opening" : "Turned off (0%)",
      lit: capped.length > 0 },
    { title: "Basement dump", sub: relief.exhausted ? "Taking the rest now" : "Last resort", lit: relief.exhausted, warn: true },
  ];
  return (
    <div style={{ ...card, padding: "0.8rem 1rem", marginTop: 12 }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", gap: 8, marginBottom: 8 }}>
        <div style={{ fontSize: "0.68rem", fontWeight: 700, letterSpacing: "0.06em", textTransform: "uppercase", color: "var(--text-muted)" }}>
          Before air goes to the basement
        </div>
        <div style={{ fontSize: "0.76rem", color: "var(--text-secondary)" }}>{auto ? relief.status : "Needs Auto"}</div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))", gap: 6 }}>
        {lines.map((l, i) => {
          const color = l.warn ? "var(--warning)" : "var(--accent)";
          return (
            <div key={l.title} style={{
              display: "flex", gap: 8, alignItems: "flex-start", padding: "0.5rem 0.6rem", borderRadius: 10,
              border: `1px solid ${l.lit ? color : "var(--border)"}`,
              background: l.lit ? (l.warn ? "var(--tint-warning)" : "var(--bg-surface-alt)") : "transparent",
            }}>
              <span style={{
                flex: "0 0 auto", width: 20, height: 20, borderRadius: "50%", fontSize: "0.7rem", fontWeight: 800,
                display: "flex", alignItems: "center", justifyContent: "center",
                background: l.lit ? color : "var(--bg-surface-alt)", color: l.lit ? "white" : "var(--text-muted)",
              }}>{i + 1}</span>
              <span style={{ minWidth: 0 }}>
                <span style={{ display: "block", fontSize: "0.78rem", fontWeight: 700, color: l.lit ? "var(--text-primary)" : "var(--text-secondary)" }}>{l.title}</span>
                <span style={{ display: "block", fontSize: "0.7rem", color: "var(--text-muted)" }}>{l.sub}</span>
              </span>
            </div>
          );
        })}
      </div>
      {relief.lastAction && (
        <div style={{ fontSize: "0.7rem", color: "var(--text-muted)", marginTop: 6 }}>
          Last: {relief.lastAction.text} · {new Date(relief.lastAction.at).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}
        </div>
      )}
    </div>
  );
}

const pillBtn = (active, color, textColor) => ({
  border: "none", borderRadius: 999, padding: "0.3rem 0.75rem", fontWeight: 700, fontSize: "0.78rem",
  cursor: "pointer", whiteSpace: "nowrap",
  background: active ? color : "var(--bg-surface-alt)",
  color: active ? textColor : "var(--text-secondary)",
});

export default function StaticPressureCard() {
  const { state, history, error, setOptions, resetFilter } = useStaticPressure();
  const [showSetup, setShowSetup] = useState(false);
  const [draft, setDraft] = useState({});

  if (!state) return null;

  const { readings, step, running, mode, thresholds, filter, baseline, faults } = state;
  const stepUpAt = step === "Low" ? thresholds?.upFromLowIn : step === "Medium" ? thresholds?.upFromMediumIn : null;

  function commit(key, parse) {
    if (draft[key] === undefined) return;
    const v = parse(draft[key]);
    setDraft(d => ({ ...d, [key]: undefined }));
    if (v === null || Number.isNaN(v)) return;
    setOptions({ [key]: v });
  }

  const reliefMax = Number(draft.reliefMaxPercent ?? state.relief?.maxPercent ?? 50);
  const commitRelief = () => commit("reliefMaxPercent", v => Math.round(Number(v)));

  function confirmResetFilter() {
    if (window.confirm("Reset the filter gauge to 0%? Only needed if you swapped a filter that was still nearly clean, or switched to a different kind — normal changes are detected on their own.")) resetFilter();
  }

  const filterLine = filter.note
    ? filter.note
    : !filter.installedAt
      ? "Learning the clean-filter reading from the next few calls"
      : `In for ${filter.ageDays} day${filter.ageDays === 1 ? "" : "s"}` +
        (filter.lastChange && !filter.lastChange.manual ? ` · new filter spotted ${shortDate(filter.lastChange.at)}` : "") +
        (filter.stillLearning.length > 0 ? ` · learning ${filter.stillLearning.join(", ")}` : "");

  const inputStyle = {
    width: 64, padding: "0.35rem 0.45rem", textAlign: "center", fontSize: "0.82rem",
    background: "var(--bg-card)", color: "var(--text-primary)", border: "1px solid var(--border)", borderRadius: 8,
  };

  return (
    <div style={{ ...card, padding: "1rem 1.1rem", marginBottom: "1.5rem" }}>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <div style={{ fontWeight: 700, fontSize: "1rem", color: "var(--text-primary)" }}>Airflow &amp; filter</div>
        {state.simulated && (
          <span style={{ fontSize: "0.7rem", fontWeight: 700, color: "#92400e", background: "var(--tint-warning)", borderRadius: 999, padding: "0.15rem 0.55rem" }}>
            SIMULATED
          </span>
        )}
        <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
          {MODES.map(m => (
            <button key={m.id} title={m.hint} onClick={() => setOptions({ mode: m.id })}
              style={pillBtn(mode === m.id, "var(--accent)", "white")}>
              {m.label}
            </button>
          ))}
          <button onClick={() => setShowSetup(v => !v)} aria-label="Pressure setup" title="Setup" style={{
            width: 30, height: 30, borderRadius: "50%", border: "none", cursor: "pointer",
            background: showSetup ? "var(--accent)" : "var(--bg-surface-alt)", color: showSetup ? "white" : "var(--text-secondary)",
            display: "flex", alignItems: "center", justifyContent: "center",
          }}>
            <FaCog size={12} />
          </button>
        </div>
      </div>

      {!state.simulated && !state.sensors.tesp.ok && !state.sensors.filter.ok && mode === "off" && (
        <div style={{ fontSize: "0.78rem", color: "var(--text-muted)", marginBottom: 10 }}>
          Pressure sensors aren't connected yet. Nothing changes on the air handler until you wire them and pick Auto.
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12 }}>
        <Tile title="Total static (TESP)">
          <div style={{ fontSize: "1.9rem", fontWeight: 800, color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
            {readings.tespOk ? fmt(readings.tespIn) : "—"}
          </div>
          <TespBar value={readings.tespOk ? readings.tespIn : null} limit={state.maxTespIn} />
          <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.68rem", color: "var(--text-muted)" }}>
            <span>0</span><span>0.5</span><span>{state.maxTespIn.toFixed(2)} limit</span>
          </div>
          <div style={{ fontSize: "0.8rem", color: "var(--text-secondary)", marginTop: 6 }}>
            Duct {readings.ok ? fmt(readings.ductIn) : "—"} · filter {readings.filterOk ? fmt(readings.filterIn) : "—"}
          </div>
          <div style={{ borderTop: "1px solid var(--border)", marginTop: 10, paddingTop: 8 }}>
            <div style={{ display: "flex", justifyContent: "space-between", fontSize: "0.74rem", color: "var(--text-secondary)" }}>
              <span>Relief zones may open</span>
              <b style={{ color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
                {reliefMax === 0 ? "never" : `up to ${reliefMax}%`}
              </b>
            </div>
            <input type="range" min={0} max={100} step={5} value={reliefMax}
              aria-label="Relief zone maximum opening"
              onChange={e => setDraft(d => ({ ...d, reliefMaxPercent: e.target.value }))}
              onPointerUp={commitRelief} onKeyUp={commitRelief} onBlur={commitRelief}
              style={{ width: "100%", accentColor: "var(--accent)", margin: "4px 0 0" }} />
            <div style={{ fontSize: "0.68rem", color: "var(--text-muted)" }}>
              For zones that aren't calling, when the fan's already on its lowest step
            </div>
          </div>
        </Tile>

        <Tile title="Fan step">
          <div style={{ display: "flex", gap: 6, margin: "10px 0 8px" }}>
            {STEPS.map(s => (
              <span key={s} style={{
                ...pillBtn(step === s, STEP_COLOR[s], STEP_TEXT[s]), cursor: "default",
                outline: step === s ? `3px solid ${STEP_COLOR[s]}55` : "none",
                opacity: running && !state.allowedSteps.includes(s) ? 0.4 : 1,
              }}>{s}</span>
            ))}
          </div>
          <div style={{ fontSize: "1.3rem", fontWeight: 800, color: "var(--text-primary)", fontVariantNumeric: "tabular-nums" }}>
            {running ? `${state.currentCfm.toLocaleString()} CFM` : "Idle"}
          </div>
          <div style={{ fontSize: "0.78rem", color: "var(--text-secondary)", marginTop: 4 }}>{state.reason}</div>
          {thresholds && running && mode === "auto" && (
            <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: 4 }}>
              {stepUpAt != null && <>Up at ≤ {fmt(stepUpAt)} · </>}down above {fmt(thresholds.downAboveIn)}
            </div>
          )}
          {state.zonesOpen.length > 0 && (
            <div style={{ fontSize: "0.72rem", color: "var(--text-muted)", marginTop: 4 }}>Open: {state.zonesOpen.join(" · ")}</div>
          )}
        </Tile>

        <Tile title="Filter">
          <FilterGauge pct={filter.pct} />
          <div style={{ fontSize: "0.74rem", color: "var(--text-secondary)", marginTop: 6 }}>{filterLine}</div>
          <div style={{ fontSize: "0.68rem", color: "var(--text-muted)", marginTop: 2 }}>Filter changes are detected automatically</div>
          <FilterTrend days={history} />
        </Tile>
      </div>

      {state.relief && <ReliefLines state={state} />}

      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 10, marginTop: 12, fontSize: "0.8rem", color: "var(--text-secondary)" }}>
        <span>
          Baseline: <b style={{ color: "var(--text-primary)" }}>{baseline.learned ? fmt(baseline.valueIn) : "learning"}</b>
          {baseline.learned && (
            <> · from {baseline.samples} all-zone call{baseline.samples === 1 ? "" : "s"}{baseline.updatedAt && <>, updated {shortDate(baseline.updatedAt)}</>}</>
          )}
        </span>
        <span style={{ fontSize: "0.74rem", color: "var(--text-muted)" }}>
          {baseline.pending
            ? `Checking a new value of ${fmt(baseline.pending.valueIn)} (${baseline.pending.count} of 3 calls)`
            : baseline.learned ? "Keeps itself up to date" : baseline.status}
        </span>
      </div>

      {showSetup && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 16, marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--border)", fontSize: "0.8rem", color: "var(--text-secondary)" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            Channel 23
            <input type="number" step={1} min={-20} max={0} style={inputStyle}
              value={draft.ch23 ?? state.ch23}
              onChange={e => setDraft(d => ({ ...d, ch23: e.target.value }))}
              onBlur={() => commit("ch23", v => (v.trim() === "" ? null : Math.round(Number(v))))}
              onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            TESP limit
            <input type="number" step={0.05} min={0.3} max={1.2} style={inputStyle}
              value={draft.maxTespIn ?? state.maxTespIn}
              onChange={e => setDraft(d => ({ ...d, maxTespIn: e.target.value }))}
              onBlur={() => commit("maxTespIn", v => (v.trim() === "" ? null : Number(v)))}
              onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />″
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 6 }}>
            Change filter at
            <input type="number" step={0.1} min={1.2} max={5} style={inputStyle}
              value={draft.filterChangeRatio ?? filter.changeRatio}
              onChange={e => setDraft(d => ({ ...d, filterChangeRatio: e.target.value }))}
              onBlur={() => commit("filterChangeRatio", v => (v.trim() === "" ? null : Number(v)))}
              onKeyDown={e => { if (e.key === "Enter") e.currentTarget.blur(); }} />
            × the new-filter drop
          </label>
          <button onClick={confirmResetFilter} style={{
            border: "1px solid var(--border)", borderRadius: 9, padding: "0.3rem 0.65rem", cursor: "pointer",
            background: "transparent", color: "var(--text-secondary)", fontSize: "0.75rem", fontWeight: 600,
          }}>
            Reset filter gauge
          </button>
          <span>
            Sensor A {state.sensors.tesp.ok ? "OK" : (state.sensors.tesp.lastError || "no data")} (bus {state.sensors.tesp.bus}) ·
            {" "}Sensor B {state.sensors.filter.ok ? "OK" : (state.sensors.filter.lastError || "no data")} (bus {state.sensors.filter.bus})
          </span>
        </div>
      )}

      {(faults.length > 0 || error) && (
        <div style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 6 }}>
          {faults.map(f => (
            <div key={f.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.8rem", fontWeight: 600, color: "#9a3412", background: "var(--tint-warning)", borderRadius: 8, padding: "0.45rem 0.7rem" }}>
              <FaExclamationTriangle /> {f.message}
            </div>
          ))}
          {error && <div style={{ fontSize: "0.78rem", color: "var(--danger)" }}>{error}</div>}
        </div>
      )}
    </div>
  );
}
