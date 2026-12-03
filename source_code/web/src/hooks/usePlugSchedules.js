import { useState, useEffect, useCallback } from "react";
import { getPlugSchedules, setPlugSchedule } from "../api";

const POLL_MS = 60000; // keeps each plug's "Turns on at…" line and any failure current

// Every smart plug's schedule rules, next scheduled switch, and last failed
// one — see server/services/plugSchedules.js. `schedules` stays null until
// the first fetch lands.
export function usePlugSchedules() {
  const [schedules, setSchedules] = useState(null);

  const fetchState = useCallback(async () => {
    try {
      const { data } = await getPlugSchedules();
      if (data?.plugs) setSchedules(data);
    } catch (e) {
      console.error("usePlugSchedules:", e);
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
      ({ data } = await setPlugSchedule(deviceId, label, rules));
    } catch (e) {
      throw new Error(e.response?.data?.error || e.message);
    }
    if (!data?.ok || !data.state?.plugs) throw new Error(data?.error || "Couldn't save the schedule");
    setSchedules(data.state);
  }, []);

  return { schedules, saveSchedule };
}
