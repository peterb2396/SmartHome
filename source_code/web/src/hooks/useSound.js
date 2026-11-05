import { useState, useEffect, useCallback, useRef } from "react";
import {
  getSound, setSoundZoneChannel, setSoundLocationChannel,
  addSoundChannel, renameSoundChannel, deleteSoundChannel,
} from "../api";

const POLL_MS = 15000;
const PAUSE_MS = 2000;

// Same optimistic-update/pause-after-mutation pattern as useBoiler.js, so
// a zone's channel pick doesn't visibly snap back before the next poll
// catches up. activeSource is hardware-reported (see
// server/services/sound.js) — this hook never sets it, only reads whatever
// the last poll reported.
export function useSound() {
  const [state, setState] = useState(null);
  const [loading, setLoading] = useState(true);
  const pauseUntil = useRef(0);
  // Quick successive picks each kick off their own request, and the
  // responses can arrive out of order — an earlier one landing last would
  // snap the dropdown back. This tracks which call is the most recent; any
  // response whose call has since been superseded is dropped, not applied.
  const latestCallId = useRef(0);

  const fetchState = useCallback(async () => {
    try {
      const { data } = await getSound();
      if (data && Array.isArray(data.zones)) setState(data);
    } catch (e) {
      console.warn("useSound:", e.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchState();
    const id = setInterval(() => {
      if (Date.now() >= pauseUntil.current) fetchState();
    }, POLL_MS);
    return () => clearInterval(id);
  }, [fetchState]);

  // Applies a mutation's returned state. Throws the server's own message
  // (e.g. "There's already a channel called ...") so a form can show it.
  const mutate = useCallback(async (request, optimisticUpdater) => {
    pauseUntil.current = Date.now() + PAUSE_MS;
    if (optimisticUpdater) setState(prev => prev && optimisticUpdater(prev));
    const callId = ++latestCallId.current;
    try {
      const { data } = await request();
      // A newer call has since been issued — this response is stale even
      // if it arrived intact, and applying it would undo the newer call.
      if (callId !== latestCallId.current) return;
      if (data?.ok && data.state) setState(data.state);
    } catch (e) {
      fetchState(); // undo the optimistic guess
      throw new Error(e.response?.data?.error || e.message);
    }
  }, [fetchState]);

  const setZoneChannel = useCallback((zoneId, channelId) => mutate(
    () => setSoundZoneChannel(zoneId, channelId),
    prev => ({ ...prev, zones: prev.zones.map(z => z.id === zoneId ? { ...z, channelId } : z) }),
  ).catch(e => console.warn("zone channel failed:", e.message)), [mutate]);

  // Not optimistic — re-deriving every zone in a location here would just
  // duplicate sound.js's own logic client-side; it's one deliberate pick.
  const setLocationChannel = useCallback((locationId, channelId) => mutate(
    () => setSoundLocationChannel(locationId, channelId),
  ).catch(e => console.warn("location channel failed:", e.message)), [mutate]);

  const addChannel = useCallback(name => mutate(() => addSoundChannel(name)), [mutate]);
  const renameChannel = useCallback((id, name) => mutate(() => renameSoundChannel(id, name)), [mutate]);
  const removeChannel = useCallback(id => mutate(() => deleteSoundChannel(id)), [mutate]);

  return { state, loading, setZoneChannel, setLocationChannel, addChannel, renameChannel, removeChannel, refetch: fetchState };
}
