import { useState, useEffect, useCallback } from "react";
import { getDeviceSchedules, setDeviceSchedule } from "../api";

const POLL_MS = 60000; // keeps each card's "Turns on at…" line and any failure current

// Every plug's and light's schedule rules, next scheduled switch, and last
// failed one — see server/services/deviceSchedules.js. `schedules` stays
// null until the first fetch lands.
export function useDeviceSchedules() {
  const [schedules, setSchedules] = useState(null);

  const fetchState = useCallback(async () => {
    try {
      const { data } = await getDeviceSchedules();
      if (data?.devices) setSchedules(data);
    } catch (e) {
      console.error("useDeviceSchedules:", e);
    }
  }, []);

  useEffect(() => {
    fetchState();
    const id = setInterval(fetchState, POLL_MS);
    return () => clearInterval(id);
  }, [fetchState]);

  // Throws the server's message so the schedule modal can show it.
  const saveSchedule = useCallback(async (deviceId, label, rules) => {
    let data;
    try {
      ({ data } = await setDeviceSchedule(deviceId, label, rules));
    } catch (e) {
      throw new Error(e.response?.data?.error || e.message);
    }
    if (!data?.ok || !data.state?.devices) throw new Error(data?.error || "Couldn't save the schedule");
    setSchedules(data.state);
  }, []);

  return { schedules, saveSchedule };
}
