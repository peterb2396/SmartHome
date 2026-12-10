import api from "./axios";

const token = () => localStorage.getItem("token");
// For logged-in-only routes — see server/api/requireUser.js.
const authHeader = () => ({ headers: { Authorization: `Bearer ${token()}` } });

// ── Auth ─────────────────────────────────────────────────────────────────────
export const logOrReg   = (email, password, device) => api.post("/log-or-reg", { email, password, device });
export const confirmDevice = (email, code) => api.post("/confirmDevice", { email, code });
export const resetPassword = (email) => api.post("/resetPassword", { email });
export const setNewPassword = (resetCode, pass, email) => api.post("/setNewPassword", { resetCode, pass, email });
export const getUser    = (user_id) => api.post("/user", { user_id });

// ── Settings ─────────────────────────────────────────────────────────────────
export const getSettings    = () => api.get("/settings", authHeader());
export const putSetting     = (key, value) => api.post("/settings", { key, value }, authHeader());
export const getUsers       = () => api.get("/users", authHeader());

// ── Devices / Lights (SmartThings — smart plugs / appliances only now) ───────
export const listDevices    = () => api.get("/list-devices");
export const controlLights  = (devices, on, level) =>
  api.post("/lights", { devices, on, level, password: token() });

// Plug/light schedules — run on the Pi, see server/services/deviceSchedules.js.
// Same password as /lights: a schedule switches the device just like a tap.
export const getDeviceSchedules = () => api.get("/device-schedules");
export const setDeviceSchedule  = (deviceId, label, rules) =>
  api.post(`/device-schedules/${deviceId}`, { label, rules, password: token() });

// ── Lutron Caseta (local, no SmartThings — actual light/fan switches) ───────
export const getLutronDevices   = () => api.get("/lutron/devices");
export const upsertLutronDevice = (device) => api.post("/lutron/devices", device);
export const deleteLutronDevice = (integrationId) => api.delete(`/lutron/devices/${integrationId}`);
export const controlLutronDevice = (integrationId, on, level) =>
  api.post(`/lutron/devices/${integrationId}/control`, { on, level });

// ── Presence ─────────────────────────────────────────────────────────────────
export const arrive = (who) => api.post("/arrive", { who, password: token() });
export const leave  = (who) => api.post("/leave",  { who, password: token() });

// ── Car ──────────────────────────────────────────────────────────────────────
export const startCar    = () => api.post("/car/start",  { password: token() });
export const lockCar     = () => api.post("/car/lock",   { password: token() });
export const unlockCar   = () => api.post("/car/unlock", { password: token() });
export const getCarStatus = () => api.get("/car/status");

// ── Sensors ──────────────────────────────────────────────────────────────────
export const getAllSensors = () => api.get("/sensors");
export const getSensor    = (name) => api.get(`/sensors/${name}`);

// ── Thermostat (4-zone air handler) ─────────────────────────────────────────
export const getThermostat     = () => api.get("/thermostat");
export const setThermostatZone = (id, body) => api.post(`/thermostat/zone/${id}`, body);
export const setZoneSchedule   = (id, schedule) => api.post(`/thermostat/zone/${id}/schedule`, { schedule });
// Restricted server-side to pete.buo@gmail.com — needs the logged-in
// user's token so the backend can tell who's asking, see thermostat.js.
export const setZoneBalance    = (id, balancePercent) => api.post(`/thermostat/zone/${id}/balance`, { balancePercent, password: token() });
// Same pete.buo@gmail.com-only restriction — forces heat on regardless of
// target/temperature, auto-clears after 4h server-side either way.
export const setZoneManualHeat = (id, on) => api.post(`/thermostat/zone/${id}/manual-heat`, { on, password: token() });
export const setThermostatMode = (mode) => api.post("/thermostat/mode", { mode });
export const setThermostatRates = (rates) => api.post("/thermostat/rates", rates);
export const setThermostatAvailability = (source, available) => api.post("/thermostat/availability", { source, available });
export const getZoneHistory = (id, from, to) => api.get(`/thermostat/zone/${id}/history`, { params: { from, to } });

// Static pressure autopilot + filter gauge (server/services/staticPressure.js).
// Settings and baseline are restricted server-side like damper balance;
// "new filter installed" is open to anyone.
export const getStaticPressure        = () => api.get("/thermostat/static-pressure");
export const getStaticPressureHistory = () => api.get("/thermostat/static-pressure/history");
export const setStaticPressureSettings = (body) => api.post("/thermostat/static-pressure/settings", { ...body, password: token() });
export const resetFilterGauge         = () => api.post("/thermostat/static-pressure/new-filter");

// ── Gas boiler (separate hydronic system, same 4 zones as the air handler) ──
export const getBoiler         = () => api.get("/thermostat/boiler");
export const setBoilerZone     = (id, body) => api.post(`/thermostat/boiler/zone/${id}`, body);
export const setBoilerZoneSchedule = (id, schedule) => api.post(`/thermostat/boiler/zone/${id}/schedule`, { schedule });
export const setBoilerZoneManualHeat = (id, on) => api.post(`/thermostat/boiler/zone/${id}/manual-heat`, { on, password: token() });

// ── Maintenance ──────────────────────────────────────────────────────────────
export const getMaintenance        = () => api.get("/maintenance");
export const addMaintenanceTask    = (label, frequency) => api.post("/maintenance/task", { label, frequency });
export const updateMaintenanceTask = (id, body) => api.patch(`/maintenance/task/${id}`, body);
export const deleteMaintenanceTask = (id) => api.delete(`/maintenance/task/${id}`);
export const completeMaintenanceTask = (id) => api.post(`/maintenance/task/${id}/complete`);

// Laundry (dryer lint-trap reminder)
export const getLaundry          = () => api.get("/laundry");
export const setLaundryThreshold = (lintThreshold) => api.post("/laundry/threshold", { lintThreshold });
export const resetLaundry        = () => api.post("/laundry/reset");

// ── Console ──────────────────────────────────────────────────────────────────
export const getConsoleNodes    = () => api.get("/console/nodes", authHeader());
export const configureConsoleNode = (uniqueId, body) => api.post(`/console/nodes/${uniqueId}/configure`, body, authHeader());
export const deleteConsoleNode  = (uniqueId) => api.delete(`/console/nodes/${uniqueId}`, authHeader());
export const getMonitorZones    = () => api.get("/console/monitor-zones", authHeader());
export const getRecentLogs      = () => api.get("/console/logs/recent", { headers: { Authorization: `Bearer ${token()}` } });
export const logsStreamUrl      = () => `${api.defaults.baseURL}/console/logs/stream?token=${encodeURIComponent(token() || "")}`;
export const getGpioMap         = () => api.get("/console/gpio-map", authHeader());
export const upsertGpioPin      = (pin) => api.post("/console/gpio-map", pin, authHeader());
export const deleteGpioPin      = (pin) => api.delete(`/console/gpio-map/${pin}`, authHeader());
export const getRelayMap        = () => api.get("/console/relay-map", authHeader());
export const upsertRelay        = (relay) => api.post("/console/relay-map", relay, authHeader());
export const deleteRelay        = (address, channel) => api.delete(`/console/relay-map/${address}/${channel}`, authHeader());
export const getConsoleFaults   = () => api.get("/console/faults", authHeader());

// Remote firmware update (RP2040 nodes) — see server/services/rs485.js's
// header for the wire protocol and server/services/firmwareUpdate.js for
// the storage/orchestration this drives. Images upload as base64 (see
// firmwareUpdate.js's comment on why — reuses the existing JSON body
// limit rather than adding a raw-upload dependency).
export const getFirmwareList    = () => api.get("/console/firmware", authHeader());
export const uploadFirmware     = (filename, dataBase64) => api.post("/console/firmware", { filename, dataBase64 }, authHeader());
export const deleteFirmwareFile = (filename) => api.delete(`/console/firmware/${filename}`, authHeader());
export const flashNode          = (uniqueId, filename) => api.post(`/console/nodes/${uniqueId}/flash`, { filename }, authHeader());
export const getFlashStatus     = (uniqueId) => api.get(`/console/nodes/${uniqueId}/flash-status`, authHeader());

// Restarts the whole server process (pm2) — restricted server-side to
// pete.buo@gmail.com, see server/api/console.js's isAuthorizedUser().
export const restartServer      = () => api.post("/console/restart", { password: token() });

// ── Sound (software scaffold — see server/services/sound.js) ───────────────
export const getSound            = () => api.get("/sound");
export const setSoundZoneChannel = (id, channelId) => api.post(`/sound/zone/${id}`, { channelId });
export const setSoundLocationChannel = (locationId, channelId) => api.post(`/sound/location/${locationId}`, { channelId });
export const addSoundChannel     = (name) => api.post("/sound/channels", { name });
export const renameSoundChannel  = (id, name) => api.patch(`/sound/channels/${id}`, { name });
export const deleteSoundChannel  = (id) => api.delete(`/sound/channels/${id}`);

// ── Finance ──────────────────────────────────────────────────────────────────
export const getMonthlyStats  = () => api.get("/monthly-stats");
export const getTransactions  = (params) => api.get("/transactions", { params });
export const getTransactionsByCategory = (cat) => api.get(`/transactions/${cat}`);

// ── Cameras ──────────────────────────────────────────────────────────────────
export const getCameras         = ()        => api.get("/cameras");
export const addCamera          = (data)    => api.post("/cameras", data, { headers: { Authorization: `Bearer ${token()}` } });
export const updateCamera       = (id, data)=> api.put(`/cameras/${id}`, data, { headers: { Authorization: `Bearer ${token()}` } });
export const deleteCamera       = (id)      => api.delete(`/cameras/${id}`, { headers: { Authorization: `Bearer ${token()}` } });
export const getCameraSnapshot  = (id)      => api.get(`/cameras/${id}/snapshot`);
export const startCameraRecord  = (id)      => api.post(`/cameras/${id}/record/start`, {}, { headers: { Authorization: `Bearer ${token()}` } });
export const stopCameraRecord   = (id)      => api.post(`/cameras/${id}/record/stop`,  {}, { headers: { Authorization: `Bearer ${token()}` } });
export const getCameraRecordings= (id, params) => api.get(`/cameras/${id}/recordings`, { params });
export const streamRecordingUrl = (recId)   => `${api.defaults.baseURL}/cameras/recordings/${recId}/stream`;
export const deleteRecording    = (recId)   => api.delete(`/cameras/recordings/${recId}`, { headers: { Authorization: `Bearer ${token()}` } });
export const getCameraStorage   = (id)      => api.get(`/cameras/${id}/storage`);
