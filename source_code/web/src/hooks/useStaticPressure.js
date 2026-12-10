import { useState, useEffect, useCallback } from "react";
import {
  getStaticPressure, getStaticPressureHistory,
  setStaticPressureSettings, setStaticPressureBaseline, newFilterInstalled,
} from "../api";

const POLL_MS = 10000;
const HISTORY_POLL_MS = 10 * 60 * 1000;

// Live duct pressure / fan step / filter gauge — see
// server/services/staticPressure.js. Polled faster than the thermostat
// since the readings move second to second while a call is running.
export function useStaticPressure() {
  const [state, setState] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState(null);

  const fetchState = useCallback(async () => {
    try {
      const { data } = await getStaticPressure();
      setState(data);
      setError(null);
    } catch (e) {
      setError(e.message || "Unable to reach the pressure service");
    }
  }, []);

  const fetchHistory = useCallback(async () => {
    try {
      const { data } = await getStaticPressureHistory();
      if (Array.isArray(data?.days)) setHistory(data.days);
    } catch (e) {
      console.warn("useStaticPressure history:", e.message);
    }
  }, []);

  useEffect(() => {
    fetchState();
    fetchHistory();
    const a = setInterval(fetchState, POLL_MS);
    const b = setInterval(fetchHistory, HISTORY_POLL_MS);
    return () => { clearInterval(a); clearInterval(b); };
  }, [fetchState, fetchHistory]);

  // Every mutation returns the fresh state — apply it directly, same as
  // the thermostat routes, so the UI never flickers back to the old value.
  async function apply(request) {
    try {
      const { data } = await request();
      if (data?.state) setState(data.state);
      setError(null);
      return true;
    } catch (e) {
      setError(e.response?.data?.error || e.message);
      return false;
    }
  }

  return {
    state, history, error,
    setOptions: (body) => apply(() => setStaticPressureSettings(body)),
    setBaseline: (value) => apply(() => setStaticPressureBaseline(value)),
    newFilter: () => apply(newFilterInstalled),
    refetch: fetchState,
  };
}
