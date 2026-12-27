"use strict";

const FEED = "https://maps.reclaim.city/bengaluru/rt/";
const areas = {
  majestic: [12.9766, 77.5713],
  yelahanka: [13.1007, 77.5963],
  hebbal: [13.0358, 77.5970],
  peenya: [13.0320, 77.5190],
  indiranagar: [12.9784, 77.6408],
  koramangala: [12.9352, 77.6245],
  whitefield: [12.9698, 77.7500],
  marathahalli: [12.9591, 77.6974],
  krpuram: [13.0075, 77.6959],
  electroniccity: [12.8450, 77.6600],
  banashankari: [12.9250, 77.5640],
  kengeri: [12.9170, 77.4830],
  yeshwanthpur: [13.0285, 77.5400]
};
const $ = id => document.getElementById(id);
function element(tag, text, className) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
const DEFAULT_MAP_CENTER = [12.9766, 77.5713];
const map = L.map("map", { preferCanvas: true }).setView(DEFAULT_MAP_CENTER, 13);
// Use the exact public raster endpoint (without legacy a/b/c subdomain sharding).
const BASEMAP_TILES = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
L.tileLayer(BASEMAP_TILES, {
  maxZoom: 19,
  referrerPolicy: "strict-origin-when-cross-origin",
  updateWhenZooming: false,
  attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
}).addTo(map);

const stopLayer = L.layerGroup().addTo(map);
const layer = L.layerGroup().addTo(map);
const recoveryLayer = L.layerGroup().addTo(map);
const simulationLayer = L.layerGroup().addTo(map);
const closedRoadLayer = L.layerGroup().addTo(map);
let buses = [];
let trips = new Map();
let routesById = new Map();
let stopsById = new Map();
let staticStops = [];
let staticTrips = [];
let stopsGrid = new Map();
let calendarByService = new Map();
let calendarExceptions = new Map();
let liveBusesByTrip = new Map();
let selectedBusId = "";
let selectedRouteShort = "";
const simulatedBreakdowns = new Map();
let markers = new Map();
let requestInFlight = false;
let recoveryChoices = [];
let cEngine = null;
let cRoadNodeCount = 0;
let cStreetReady = false;
let cEnginePromise = null;
let scheduleReady = false;
let schedulePromise = null;
let simRoutesReady = false;
let userMovedMap = false;
const STOP_GRID_DEGREES = 0.01;
let selectingClosure = false, closurePoints = [];
const simBuses = [
  { id:"SIM-1", stops:[[12.982,77.56],[12.9766,77.5713],[12.984,77.59]] },
  { id:"SIM-2", stops:[[12.968,77.56],[12.9766,77.5713],[12.986,77.60]] },
  { id:"SIM-3", stops:[[12.989,77.57],[12.9766,77.5713],[12.958,77.59]] }
];
const walkingRouteCache = new Map();


function ageLabel(timestamp) {
  const seconds = Math.max(0, Math.floor(Date.now() / 1000 - timestamp));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  return `${Math.floor(seconds / 3600)}h ago`;
}

function positionFor(bus) {
  const position = bus.vehicle?.position || {};
  const breakdown = simulatedBreakdowns.get(bus.id);
  return breakdown ? { ...position, latitude: breakdown.latitude, longitude: breakdown.longitude } : position;
}

function stopName(stopId) {
  if (stopId == null || stopId === "") return "Stop name unavailable";
  return stopsById.get(String(stopId)) || "Stop name unavailable";
}

function stopLabel(stop) {
  const parent = stop.parent >= 0 ? staticStops[stop.parent] : null;
  return parent && parent.name !== stop.name ? `${stop.name} — ${parent.name}` : stop.name;
}

function buildStopIndexes() {
  stopsById = new Map(staticStops.map((stop, index) => [stop.id, stop.name]));
  const stopIndexById = new Map(staticStops.map((stop, index) => [stop.id, index]));
  stopsGrid = new Map();
  staticStops.forEach((stop, index) => {
    stop.parent = stop.parentId ? (stopIndexById.get(stop.parentId) ?? -1) : -1;
    const key = `${Math.floor(stop.lon / STOP_GRID_DEGREES)}:${Math.floor(stop.lat / STOP_GRID_DEGREES)}`;
    if (!stopsGrid.has(key)) stopsGrid.set(key, []);
    stopsGrid.get(key).push(index);
  });
}

function stopsInBounds(bounds) {
  const south = bounds.getSouth(), north = bounds.getNorth();
  const west = bounds.getWest(), east = bounds.getEast();
  const minX = Math.floor(west / STOP_GRID_DEGREES), maxX = Math.floor(east / STOP_GRID_DEGREES);
  const minY = Math.floor(south / STOP_GRID_DEGREES), maxY = Math.floor(north / STOP_GRID_DEGREES);
  const cellCount = (maxX - minX + 1) * (maxY - minY + 1);
  if (cellCount > 12000) {
    return staticStops.filter(stop => bounds.contains([stop.lat, stop.lon]));
  }
  const visible = [];
  for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
    for (const index of stopsGrid.get(`${x}:${y}`) || []) {
      const stop = staticStops[index];
      if (bounds.contains([stop.lat, stop.lon])) visible.push(stop);
    }
  }
  return visible;
}

function requestUserLocation() {
  const status = $("location-state");
  if (!navigator.geolocation) {
    status.textContent = "Location unavailable · map selection unchanged";
    return;
  }
  status.textContent = "Requesting location permission…";
  navigator.geolocation.getCurrentPosition(({ coords }) => {
    if (userMovedMap) { status.textContent = "Keeping the map area you selected"; return; }
    map.setView([coords.latitude, coords.longitude], 14, { animate: true });
    status.textContent = "Showing buses near your location";
  }, () => {
    status.textContent = "Location not shared · map selection unchanged";
  }, { enableHighAccuracy: false, timeout: 8000, maximumAge: 120000 });
}

async function inflateJsonGzip(url) {
  const response = await fetch(url, { cache: "no-cache" });
  if (!response.ok) throw new Error(`${url} request failed (${response.status})`);
  if (!window.DecompressionStream) throw new Error("A current browser with gzip decompression support is required.");
  const compressed = new Blob([await response.arrayBuffer()]);
  return new Response(compressed.stream().pipeThrough(new DecompressionStream("gzip"))).json();
}

function copyIntsIntoWasm(values) {
  const data = values instanceof Int32Array ? values : Int32Array.from(values);
  const pointer = cEngine.bmtc_alloc(data.byteLength);
  if (!pointer) throw new Error("C engine could not allocate its input buffer.");
  new Int32Array(cEngine.memory.buffer, pointer, data.length).set(data);
  return pointer;
}

async function loadCRecoveryEngine() {
  const wasmResponse = await fetch("bmtc-engine.wasm", { cache: "no-cache" });
  if (!wasmResponse.ok) throw new Error(`C recovery engine failed to load (${wasmResponse.status})`);
  const { instance } = await WebAssembly.instantiate(await wasmResponse.arrayBuffer());
  cEngine = instance.exports;
  if (!cEngine.memory || !cEngine.bmtc_web_query) throw new Error("C recovery engine exports are incomplete.");
  if (cEngine._initialize) cEngine._initialize();
  const road = await inflateJsonGzip("street-network.json.gz");
  const nodes = new Int32Array(road.nodes.length * 2);
  for (let i = 0; i < road.nodes.length; i++) {
    const point = road.nodes[i];
    nodes[i * 2] = Math.round(point[0] * 1e6);
    nodes[i * 2 + 1] = Math.round(point[1] * 1e6);
  }
  const edges = new Int32Array(road.edges.length * 5);
  for (let i = 0; i < road.edges.length; i++) {
    const edge = road.edges[i], offset = i * 5;
    edges[offset] = edge[0]; edges[offset + 1] = edge[1]; edges[offset + 2] = edge[2];
    edges[offset + 3] = edge[3]; edges[offset + 4] = edge[4];
  }
  const nodePointer = copyIntsIntoWasm(nodes), edgePointer = copyIntsIntoWasm(edges);
  if (!cEngine.bmtc_web_load_roads(nodes.length / 2, nodePointer, edges.length / 5, edgePointer)) throw new Error("C engine rejected the OSM street graph.");
  cEngine.bmtc_free(nodePointer); cEngine.bmtc_free(edgePointer);
  const stopCoords = new Int32Array(staticStops.length * 2);
  staticStops.forEach((stop, i) => { stopCoords[i * 2] = Math.round(stop.lat * 1e6); stopCoords[i * 2 + 1] = Math.round(stop.lon * 1e6); });
  const stopPointer = copyIntsIntoWasm(stopCoords);
  if (!cEngine.bmtc_web_load_stops(staticStops.length, stopPointer)) throw new Error("C engine could not index BMTC stop locations.");
  cEngine.bmtc_free(stopPointer);
  cRoadNodeCount = road.nodes.length;
  cStreetReady = true;
}

function ensureCRecoveryEngine() {
  if (cStreetReady) return Promise.resolve();
  if (!cEnginePromise) {
    cEnginePromise = loadCRecoveryEngine().catch(error => {
      cEnginePromise = null;
      throw error;
    });
  }
  return cEnginePromise;
}

async function loadTransitSchedule() {
  const index = await inflateJsonGzip("transit-index.json.gz");
  staticTrips = index.trips;
  calendarByService = new Map(index.calendar.map(row => [row[0], row]));
  calendarExceptions = new Map(index.exceptions.map(row => [`${row[0]}:${row[1]}`, Number(row[2])]));
  scheduleReady = true;
}

function ensureTransitSchedule() {
  if (scheduleReady) return Promise.resolve();
  if (!schedulePromise) {
    schedulePromise = loadTransitSchedule().catch(error => {
      schedulePromise = null;
      throw error;
    });
  }
  return schedulePromise;
}

function renderStopLayer() {
  if (!staticStops.length) return;
  stopLayer.clearLayers();
  if (!$('show-stops').checked) {
    $('stop-layer-count').textContent = 'Bus-stop markers hidden';
    return;
  }
  const bounds = map.getBounds();
  const visible = stopsInBounds(bounds);
  const zoom = map.getZoom();
  if (zoom < 14 || visible.length > 500) {
    const clusters = new Map();
    for (const stop of visible) {
      const point = map.latLngToLayerPoint([stop.lat, stop.lon]);
      const key = `${Math.floor(point.x / 48)}:${Math.floor(point.y / 48)}`;
      if (!clusters.has(key)) clusters.set(key, { x: 0, y: 0, count: 0 });
      const cluster = clusters.get(key);
      cluster.x += stop.lat; cluster.y += stop.lon; cluster.count++;
    }
    for (const cluster of clusters.values()) {
      const position = [cluster.x / cluster.count, cluster.y / cluster.count];
      const marker = L.marker(position, { icon: L.divIcon({ className: '', html: `<span class="bus-stop-cluster">${cluster.count}</span>`, iconSize: [31, 31], iconAnchor: [15, 15] }) });
      marker.bindPopup(`${cluster.count} BMTC bus stops in this area. Zoom in to see each stop.`).addTo(stopLayer);
    }
    $('stop-layer-count').textContent = `${visible.length.toLocaleString()} stops in view · grouped; zoom in to inspect`;
    return;
  }
  for (const stop of visible) {
    const marker = L.circleMarker([stop.lat, stop.lon], {
      radius: zoom >= 15 ? 6 : 5,
      color: '#07131b', weight: 2, opacity: 1,
      fillColor: '#ffc928', fillOpacity: 1,
      className: 'bus-stop-marker'
    });
    marker.bindTooltip(stopLabel(stop), { direction: 'top', offset: [0, -5], className: 'stop-tooltip' });
    const popupContent = document.createElement('div');
    const title = element('strong', 'BMTC bus stop');
    const name = element('div', stopLabel(stop));
    popupContent.append(title, name);
    marker.bindPopup(popupContent).addTo(stopLayer);
  }
  $('stop-layer-count').textContent = `${visible.length.toLocaleString()} BMTC bus stops in view · hover or tap a marker`;
}

function kolkataDateParts(epoch = Date.now()) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
    weekday: "short", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
  }).formatToParts(epoch);
  return Object.fromEntries(parts.map(part => [part.type, part.value]));
}

function serviceDateKey(date) { return `${date.getUTCFullYear()}${String(date.getUTCMonth() + 1).padStart(2, "0")}${String(date.getUTCDate()).padStart(2, "0")}`; }

function activeServiceContexts(now = Date.now()) {
  const current = kolkataDateParts(now);
  const baseDate = new Date(Date.UTC(Number(current.year), Number(current.month) - 1, Number(current.day)));
  const weekdayNumber = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const currentSeconds = Number(current.hour) * 3600 + Number(current.minute) * 60 + Number(current.second);
  const dates = [0, 1];
  if (currentSeconds < 5 * 3600) dates.unshift(-1);
  const contexts = [];
  for (const dayOffset of dates) {
    const date = new Date(baseDate.getTime() + dayOffset * 86400000);
    const dateKey = serviceDateKey(date);
    const weekday = (date.getUTCDay() + 6) % 7;
    const midnight = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) - 330 * 60000;
    for (const [serviceId, calendar] of calendarByService) {
      const runsByCalendar = dateKey >= calendar[1] && dateKey <= calendar[2] && Number(calendar[3 + weekday]) === 1;
      const exception = calendarExceptions.get(`${serviceId}:${dateKey}`);
      const runs = exception === 1 || (exception !== 2 && runsByCalendar);
      if (runs) contexts.push({ dateKey, midnight, serviceId });
    }
    for (const [key, exception] of calendarExceptions) {
      const [serviceId, exceptionDate] = key.split(":");
      if (exceptionDate === dateKey && exception === 1 && !contexts.some(item => item.dateKey === dateKey && item.serviceId === serviceId)) {
        contexts.push({ dateKey, midnight, serviceId });
      }
    }
  }
  return contexts;
}

function scheduledEvent(context, seconds) {
  return seconds < 0 ? NaN : context.midnight + seconds * 1000;
}

function liveEventTime(update, stopSequence, stopId, kind) {
  const entry = (update?.stopTimeUpdate || []).find(item =>
    (item.stopSequence != null && Number(item.stopSequence) === stopSequence) ||
    (item.stopSequence == null && String(item.stopId) === String(stopId))
  );
  const event = entry?.[kind] || entry?.arrival || entry?.departure;
  const time = Number(event?.time || 0) * 1000;
  return time > 0 ? time : NaN;
}

function liveBusForTrip(trip) {
  const bus = liveBusesByTrip.get(trip[0]);
  if (!bus || simulatedBreakdowns.has(bus.id)) return null;
  const timestamp = Number(bus.vehicle.timestamp || 0);
  return Date.now() / 1000 - timestamp <= 180 ? bus : null;
}

function destinationStopIndex() {
  const query = $("destination-stop").value.trim().toLocaleLowerCase();
  if (!query) return -1;
  return staticStops.findIndex(stop => stopLabel(stop).toLocaleLowerCase() === query || stop.name.toLocaleLowerCase() === query);
}

function suggestDestinationStops() {
  const input = $("destination-stop");
  const query = input.value.trim().toLocaleLowerCase();
  const list = $("destination-options");
  if (query.length < 2) { list.replaceChildren(); return; }
  const matches = staticStops.filter(stop => stopLabel(stop).toLocaleLowerCase().includes(query)).slice(0, 30);
  list.replaceChildren(...matches.map(stop => {
    const option = document.createElement("option"); option.value = stopLabel(stop); return option;
  }));
}

function rootStopIndex(index) {
  const parent = staticStops[index]?.parent ?? -1;
  return parent >= 0 ? parent : index;
}

function buildEngineConnections(nowMs) {
  const contexts = activeServiceContexts(nowMs);
  const now = Math.floor(nowMs / 1000), maxTime = now + 18 * 60 * 60;
  const rows = [];
  let tripRunCount = 0;
  for (const context of contexts) {
    for (let tripIndex = 0; tripIndex < staticTrips.length; tripIndex++) {
      const trip = staticTrips[tripIndex];
      if (trip[2] !== context.serviceId) continue;
      const liveBus = liveBusesByTrip.get(trip[0]);
      if (liveBus && simulatedBreakdowns.has(liveBus.id)) continue;
      const update = liveBus && Date.now() / 1000 - Number(liveBus.vehicle.timestamp || 0) <= 180 ? trips.get(trip[0]) : null;
      const runId = tripRunCount++;
      for (let sequence = 0; sequence + 1 < trip[5].length; sequence++) {
        const from = rootStopIndex(trip[5][sequence]), to = rootStopIndex(trip[5][sequence + 1]);
        if (from === to) continue;
        const fromIndex = trip[5][sequence], toIndex = trip[5][sequence + 1];
        const scheduledDeparture = scheduledEvent(context, Number(trip[8][sequence] >= 0 ? trip[8][sequence] : trip[7][sequence]));
        const scheduledArrival = scheduledEvent(context, Number(trip[7][sequence + 1] >= 0 ? trip[7][sequence + 1] : trip[8][sequence + 1]));
        const realtimeDeparture = update ? liveEventTime(update, Number(trip[6][sequence]), staticStops[fromIndex].id, "departure") : NaN;
        const realtimeArrival = update ? liveEventTime(update, Number(trip[6][sequence + 1]), staticStops[toIndex].id, "arrival") : NaN;
        const departure = Math.floor((Number.isFinite(realtimeDeparture) && realtimeDeparture > nowMs ? realtimeDeparture : scheduledDeparture) / 1000);
        const arrival = Math.floor((Number.isFinite(realtimeArrival) && realtimeArrival > 0 ? realtimeArrival : scheduledArrival) / 1000);
        if (!Number.isFinite(departure) || !Number.isFinite(arrival) || departure < now || departure > maxTime || arrival < departure || arrival > maxTime + 2 * 3600) continue;
        rows.push(from, to, departure, arrival, runId, tripIndex, 0, sequence);
      }
    }
  }
  return { connections: Int32Array.from(rows), tripRunCount };
}

function readEngineChoice(index, destinationIndex, nowSeconds) {
  const get = (field, leg = 0) => cEngine.bmtc_web_option_field(index, field, leg);
  const kind = get(0), arrival = get(1), walkMeters = get(2), walkSeconds = get(3), legCount = get(4);
  if (kind === 0) return {
    mode: "walk", destinationIndex: rootStopIndex(destinationIndex), arrival, walkMeters,
    firstWalkMinutes: Math.ceil(walkSeconds / 60), totalMinutes: Math.max(1, Math.ceil((arrival - nowSeconds) / 60))
  };
  const ride = leg => {
    const tripIndex = get(5, leg), trip = staticTrips[tripIndex];
    if (!trip) return null;
    const boardIndex = get(7, leg), alightIndex = get(8, leg), departure = get(9, leg), legArrival = get(10, leg);
    const liveBus = liveBusForTrip(trip), update = liveBus ? trips.get(trip[0]) : null;
    return { trip, liveBus, livePrediction: Boolean(update?.stopTimeUpdate?.length), boardIndex, alightIndex, boardTime: departure * 1000, arrival: legArrival * 1000 };
  };
  const first = ride(0), second = legCount > 1 ? ride(1) : null;
  if (!first) return null;
  const firstStop = staticStops[first.boardIndex], transferStop = second ? staticStops[first.alightIndex] : null;
  const secondBoardStop = second ? staticStops[second.boardIndex] : null;
  const firstWalkMinutes = Math.ceil(walkSeconds / 60);
  return {
    mode: "bus", first, second, firstStop, transferStop, secondBoardStop, arrival,
    walkMeters, firstWalkMinutes,
    firstWaitMinutes: Math.max(0, Math.ceil((first.boardTime / 1000 - nowSeconds - walkSeconds) / 60)),
    firstRideMinutes: Math.max(1, Math.ceil((first.arrival - first.boardTime) / 60000)),
    transferWalkMeters: 0, transferWalkMinutes: 0,
    transferWaitMinutes: second ? Math.max(0, Math.ceil((second.boardTime - first.arrival) / 60000)) : 0,
    secondRideMinutes: second ? Math.max(1, Math.ceil((second.arrival - second.boardTime) / 60000)) : 0,
    totalMinutes: Math.max(1, Math.ceil((arrival - nowSeconds) / 60)),
    livePrediction: first.livePrediction && (!second || second.livePrediction)
  };
}

async function findJourneyOptions() {
  const breakdown = simulatedBreakdowns.get(selectedBusId);
  const destinationIndex = destinationStopIndex();
  if (!breakdown) {
    $("recovery-results").replaceChildren(element("p", "Select a bus and simulate its breakdown first.", "recovery-empty"));
    return;
  }
  if (destinationIndex < 0) {
    $("destination-help").textContent = "Choose a destination from the stop-name suggestions.";
    return;
  }
  const findButton = $("find-recovery");
  findButton.disabled = true;
  findButton.textContent = "Loading city route data…";
  $("recovery-results").replaceChildren(element("p", "Loading the C routing engine and BMTC timetable for this search…", "recovery-empty"));
  try {
    await Promise.all([ensureCRecoveryEngine(), ensureTransitSchedule()]);
  } catch (error) {
    $("recovery-results").replaceChildren(element("p", `Route data could not be loaded: ${error.message}`, "recovery-empty"));
    findButton.disabled = false;
    findButton.textContent = "Find bus options";
    return;
  }
  findButton.textContent = "Find bus options";
  if (!simulatedBreakdowns.has(selectedBusId)) { updateRecoveryControls(); return; }
  const destination = staticStops[destinationIndex];
  const nowMs = Date.now(), nowSeconds = Math.floor(nowMs / 1000);
  const { connections, tripRunCount } = buildEngineConnections(nowMs);
  const pointer = copyIntsIntoWasm(connections);
  cEngine.bmtc_web_query(breakdown.latitude, breakdown.longitude, rootStopIndex(destinationIndex), nowSeconds,
    pointer, connections.length / 8, tripRunCount);
  cEngine.bmtc_free(pointer);
  recoveryChoices = Array.from({ length: cEngine.bmtc_web_option_count() }, (_, index) => readEngineChoice(index, destinationIndex, nowSeconds))
    .filter(Boolean).sort((a, b) => a.totalMinutes - b.totalMinutes);
  renderRecoveryResults(destination);
  updateRecoveryControls();
}

function minutesText(minutes) {
  const hours = Math.floor(minutes / 60), remainder = minutes % 60;
  return hours ? `${hours} hr ${remainder} min` : `${minutes} min`;
}

function busDescription(ride) {
  const route = ride.trip[1], routeInfo = routesById.get(route);
  const short = routeInfo?.short || route;
  const endpoints = routeEndpoints(routeInfo);
  const direction = ride.trip[4] ? ` toward ${ride.trip[4]}` : endpoints && ride.trip[3] !== ""
    ? ` (${Number(ride.trip[3]) === 0 ? `${endpoints[0]} → ${endpoints[1]}` : `${endpoints[1]} → ${endpoints[0]}`})` : "";
  const vehicle = ride.liveBus ? ` · live bus ${busLabel(ride.liveBus)}` : " · scheduled service; vehicle not confirmed";
  return `Route ${short}${direction}${vehicle}`;
}

function renderRecoveryResults(destination) {
  const container = $("recovery-results");
  container.replaceChildren();
  container.append(element("p", "The C engine compares mapped walking with scheduled bus journeys. Bus legs are listed by stop because BMTC road geometry is not included in this feed.", "muted"));
  if (!recoveryChoices.length) {
    const message = element("p", "No walking or direct/one-transfer journey was found inside the loaded street-graph coverage. Try another destination or a nearby boarding stop.", "recovery-empty");
    container.append(message);
    return;
  }
  const best = Math.min(...recoveryChoices.map(choice => choice.totalMinutes));
  for (const [index, choice] of recoveryChoices.entries()) {
    const card = document.createElement("article");
    card.className = `recovery-card${choice.totalMinutes === best ? " best" : ""}`;
    const title = element("h4", choice.mode === "walk" ? "Walk all the way" : choice.second ? "Bus · one transfer" : "Direct bus");
    if (choice.totalMinutes === best) title.append(element("span", "Fastest", "recovery-tag"));
    const eta = element("p", `About ${minutesText(choice.totalMinutes)} total · arrive around ${new Date(Date.now() + choice.totalMinutes * 60000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`, "eta");
    const legs = document.createElement("ol"); legs.className = "recovery-legs";
    let walk;
    if (choice.mode === "walk") {
      walk = element("p", `Mapped walking distance: ${choice.walkMeters.toLocaleString()} m · about ${choice.firstWalkMinutes} min.`, "walk-description");
      legs.append(element("li", `Walk from the breakdown location to ${stopLabel(destination)} using pedestrian streets.`));
    } else {
      walk = element("p", `Walk ${choice.walkMeters.toLocaleString()} m · about ${choice.firstWalkMinutes} min to ${stopLabel(choice.firstStop)}, then wait about ${choice.firstWaitMinutes} min.`, "walk-description");
      legs.append(element("li", `${busDescription(choice.first)} · board ${stopLabel(choice.firstStop)}; ride about ${choice.firstRideMinutes} min${choice.second ? ` to ${stopLabel(choice.transferStop)}` : ` to ${stopLabel(destination)}`}.`));
      if (choice.second) {
        legs.append(element("li", `Transfer at ${stopLabel(choice.transferStop)}; wait about ${choice.transferWaitMinutes} min for the next bus.`, "transfer-description"));
        legs.append(element("li", `${busDescription(choice.second)} · board ${stopLabel(choice.secondBoardStop)}; ride about ${choice.secondRideMinutes} min to ${stopLabel(destination)}.`));
      }
    }
    const confidence = element("span", choice.mode === "walk" ? "C street-graph route · walking only" : choice.livePrediction ? "C transit search · live updates used" : "C transit search · published timetable", "recovery-tag");
    const mapButton = element("button", "Show route on map", "show-journey"); mapButton.type = "button";
    mapButton.addEventListener("click", () => showJourneyOnMap(choice, destination, card, mapButton));
    card.append(title, eta, walk, legs, confidence, mapButton);
    container.append(card);
  }
}

function journeyMarker(point, title, description, className, label) {
  const iconSize = className === "destination" ? [34, 42] : [34, 34];
  const anchor = className === "destination" ? [17, 40] : [17, 17];
  const icon = L.divIcon({
    className: "journey-marker-shell",
    html: `<span class="journey-marker ${className}" aria-hidden="true"></span>`,
    iconSize, iconAnchor: anchor
  });
  const popup = document.createElement("div");
  popup.append(element("strong", title), element("div", description));
  L.marker(point, { icon, zIndexOffset: 1200 })
    .bindPopup(popup)
    .bindTooltip(label, { permanent: true, direction: className === "destination" ? "right" : "top", offset: className === "destination" ? [12, -20] : [0, -15], className: `journey-tooltip ${className}` })
    .addTo(recoveryLayer);
}

function journeyLegend(choice) {
  const legend = $("journey-legend");
  legend.replaceChildren();
  const addKey = (className, text) => {
    const row = document.createElement("span");
    row.className = "journey-key-row";
    const line = document.createElement("i"); line.className = `journey-key ${className}`;
    row.append(line, document.createTextNode(text)); legend.append(row);
  };
  addKey("walk", choice.mode === "walk" ? "Walking route" : "Walk to boarding stop");
  if (choice.mode === "bus") addKey("bus", "Bus journey · GTFS stop sequence");
  legend.hidden = false;
}

function transitSegment(ride, startStop, endStop) {
  const sequence = ride.trip[5];
  const root = index => rootStopIndex(index);
  const starts = [];
  for (let i = 0; i < sequence.length; i++) if (root(sequence[i]) === ride.boardIndex) starts.push(i);
  let first = -1, last = -1;
  for (const start of starts) {
    for (let i = start + 1; i < sequence.length; i++) {
      if (root(sequence[i]) === ride.alightIndex) { first = start; last = i; break; }
    }
    if (first >= 0) break;
  }
  const points = [startStop.lat == null ? startStop : [startStop.lat, startStop.lon]];
  if (first >= 0) {
    for (let i = first; i <= last; i++) {
      const stop = staticStops[sequence[i]];
      if (stop) points.push([stop.lat, stop.lon]);
    }
  }
  points.push(endStop.lat == null ? endStop : [endStop.lat, endStop.lon]);
  return points;
}

function showJourneyOnMap(choice, destination, card, button) {
  recoveryLayer.clearLayers();
  $("journey-legend").hidden = true;
  const breakdown = simulatedBreakdowns.get(selectedBusId);
  if (!breakdown) return;
  const start = [breakdown.latitude, breakdown.longitude];
  const pathStop = choice.mode === "walk" ? choice.destinationIndex : choice.first.boardIndex;
  if (!cEngine.bmtc_web_walk_route_to_stop(pathStop)) {
    card.append(element("p", "No pedestrian path is available in the loaded street graph for this location.", "walk-router-note error"));
    return;
  }
  const path = [];
  for (let i = 0; i < cEngine.bmtc_web_walk_path_count(); i++) {
    const node = cEngine.bmtc_web_walk_path_node(i);
    path.push([cEngine.bmtc_web_road_lat(node) / 1e6, cEngine.bmtc_web_road_lon(node) / 1e6]);
  }
  const stopPoints = [start, ...path];
  const drawWalk = endpoint => {
    const coordinates = [start, ...path, endpoint];
    L.polyline(coordinates, { color: "#e38b17", weight: 6, opacity: .96, lineCap: "round", lineJoin: "round" }).addTo(recoveryLayer);
    stopPoints.push(endpoint);
  };
  journeyLegend(choice);
  if (choice.mode === "walk") {
    const end = [destination.lat, destination.lon];
    drawWalk(end);
    journeyMarker(start, "Breakdown location", "Start of the walking-only route.", "breakdown", "Breakdown");
    journeyMarker(end, "Destination bus stop", stopLabel(destination), "destination", `Destination · ${stopLabel(destination)}`);
  } else {
    const board = [choice.firstStop.lat, choice.firstStop.lon];
    drawWalk(board);
    journeyMarker(start, "Breakdown location", "Walk along the orange pedestrian route.", "breakdown", "Breakdown");
    journeyMarker(board, "Board bus", stopLabel(choice.firstStop), "boarding", `Board · ${stopLabel(choice.firstStop)}`);
    if (choice.second) {
      const transfer = [choice.transferStop.lat, choice.transferStop.lon];
      const secondBoard = [choice.secondBoardStop.lat, choice.secondBoardStop.lon];
      journeyMarker(transfer, "Transfer stop", stopLabel(choice.transferStop), "transfer", `Transfer · ${stopLabel(choice.transferStop)}`);
      journeyMarker(secondBoard, "Board second bus", stopLabel(choice.secondBoardStop), "boarding", `Board · ${stopLabel(choice.secondBoardStop)}`);
      const secondPath = transitSegment(choice.second, choice.secondBoardStop, destination);
      L.polyline(secondPath, { color: "#2778ef", weight: 6, opacity: .96, lineCap: "round", lineJoin: "round" }).addTo(recoveryLayer);
      stopPoints.push(...secondPath);
    }
    const end = [destination.lat, destination.lon];
    const firstPath = transitSegment(choice.first, choice.firstStop, choice.second ? choice.transferStop : destination);
    L.polyline(firstPath, { color: "#2778ef", weight: 6, opacity: .96, lineCap: "round", lineJoin: "round" }).addTo(recoveryLayer);
    stopPoints.push(...firstPath, end);
    journeyMarker(end, "Destination bus stop", stopLabel(destination), "destination", `Destination · ${stopLabel(destination)}`);
    const metres = cEngine.bmtc_web_walk_path_meters(), seconds = cEngine.bmtc_web_walk_path_seconds();
    card.querySelector(".walk-description").textContent = `C pedestrian graph: ${metres.toLocaleString()} m · about ${Math.ceil(seconds / 60)} min to ${stopLabel(choice.firstStop)}.`;
  }
  const bounds = L.latLngBounds(stopPoints);
  map.fitBounds(bounds, { padding: [45, 45], maxZoom: 16, animate: true });
}

function updateRecoveryControls() {
  const selectedBreakdown = simulatedBreakdowns.has(selectedBusId);
  $("find-recovery").disabled = !selectedBreakdown;
  if (!selectedBreakdown && recoveryChoices.length) {
    recoveryChoices = [];
    recoveryLayer.clearLayers();
    $("journey-legend").hidden = true;
    $("recovery-results").replaceChildren(element("p", "Select a bus and simulate its breakdown to start a recovery search.", "empty-detail"));
  } else if (selectedBreakdown && !recoveryChoices.length) {
    $("recovery-results").replaceChildren(element("p", "Enter your destination stop, then find the fastest bus options.", "empty-detail"));
  }
}

function routeEndpoints(route) {
  if (!route?.long) return null;
  const parts = route.long.split(/\s*(?:⇔|↔|<->)\s*/).map(value => value.trim()).filter(Boolean);
  return parts.length === 2 ? parts : null;
}

function popup(bus) {
  const vehicle = bus.vehicle || {};
  const position = positionFor(bus);
  const bearing = Number.isFinite(position.bearing) ? position.bearing : null;
  const direction = bearing === null ? "direction unavailable" : `${Math.round(bearing)}° ${compassDirection(bearing)}`;
  const route = routeFor(bus);
  const brokenDown = simulatedBreakdowns.has(bus.id);
  const speed = Number.isFinite(position.speed) ? `<div>Speed: ${(position.speed * 3.6).toFixed(1)} km/h</div>` : "";
  return `<div class="popup-title">Bus ${vehicle.vehicle?.label || vehicle.vehicle?.id || bus.id}</div>` +
    `<div>Route: ${route?.short || "not matched"}</div>` +
    `<div>Heading: ${direction}</div>` +
    speed +
    `<div>Next stop: ${stopName(vehicle.stopId)}</div>` +
    (brokenDown ? `<div class="breakdown-popup">BREAKDOWN SIMULATED</div>` : "") +
    `<div class="popup-muted">Position ${ageLabel(Number(vehicle.timestamp || 0))}</div>`;
}

function stopEta(update) {
  const seconds = update?.arrival?.time || update?.departure?.time;
  if (!seconds) return "ETA unavailable";
  const date = new Date(Number(seconds) * 1000);
  const minutes = Math.round((date.getTime() - Date.now()) / 60000);
  return minutes <= 0 ? `Due / passed · ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` :
    `${minutes} min · ${date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function tripFor(bus) {
  const id = bus.vehicle?.trip?.tripId;
  return id ? trips.get(id) : null;
}

function busLabel(bus) {
  return bus.vehicle?.vehicle?.label || bus.vehicle?.vehicle?.id || bus.id;
}

function routeFor(bus) {
  const routeId = bus.vehicle?.trip?.routeId;
  return routeId ? routesById.get(routeId) || null : null;
}

function activeRouteGroups() {
  const groups = new Map();
  for (const bus of buses) {
    const route = routeFor(bus);
    if (!route) continue;
    const key = route.short.toUpperCase();
    if (!groups.has(key)) groups.set(key, { key, short: route.short, buses: [], variants: new Map() });
    const group = groups.get(key);
    group.buses.push(bus);
    group.variants.set(route.id, route);
  }
  return [...groups.values()];
}

function routeGroup(shortName) {
  return activeRouteGroups().find(group => group.key === String(shortName).trim().toUpperCase()) || null;
}

function renderRouteSearch() {
  const query = $("route-search").value.trim().toUpperCase();
  const groups = activeRouteGroups()
    .filter(group => !query || group.short.toUpperCase().includes(query) ||
      [...group.variants.values()].some(route => route.long.toUpperCase().includes(query)))
    .sort((a, b) => b.buses.length - a.buses.length || a.short.localeCompare(b.short));
  const results = $("route-results");
  results.replaceChildren();
  for (const group of groups.slice(0, 12)) {
    const button = element("button", "", "route-result");
    const name = element("strong", group.short);
    const count = element("span", `${group.buses.length} live ${group.buses.length === 1 ? "bus" : "buses"}`);
    const endpoints = [...new Set([...group.variants.values()].map(route => route.long).filter(Boolean))];
    button.append(name, count, element("small", endpoints[0] || "Route details unavailable"));
    button.addEventListener("click", () => selectRoute(group.short));
    results.append(button);
  }
  $("route-search-help").textContent = groups.length
    ? `${groups.length.toLocaleString()} route number(s) currently have buses matched to the live feed${groups.length > 12 ? "; showing the busiest matches" : ""}.`
    : query ? "No active buses are currently matched to that route number." : "No route matches are available in the current live feed.";
}

function selectRoute(shortName) {
  const group = routeGroup(shortName);
  if (!group) {
    $("route-search-help").textContent = `No active bus is currently matched to ${shortName}.`;
    return;
  }
  selectedRouteShort = group.short;
  selectedBusId = "";
  $("bus-search").value = "";
  const points = group.buses.map(positionFor)
    .filter(position => Number.isFinite(position?.latitude) && Number.isFinite(position?.longitude))
    .map(position => [position.latitude, position.longitude]);
  if (points.length === 1) map.setView(points[0], Math.max(map.getZoom(), 15), { animate: true });
  else if (points.length > 1) map.fitBounds(L.latLngBounds(points), { padding: [55, 55], maxZoom: 14, animate: true });
  renderRouteSearch();
  renderRouteDetails();
  render();
}

function renderRouteDetails() {
  const container = $("route-details");
  if (!selectedRouteShort) {
    container.replaceChildren(element("p", "Choose a route to highlight its live buses on the map.", "empty-detail"));
    return;
  }
  const group = routeGroup(selectedRouteShort);
  if (!group) {
    container.replaceChildren(element("p", `No buses on ${selectedRouteShort} currently have a route match in the live feed.`, "empty-detail"));
    return;
  }
  const header = element("div", "", "route-detail-head");
  const heading = element("h3", `Route ${group.short}`);
  const clear = element("button", "Clear", "clear-route");
  clear.type = "button";
  clear.addEventListener("click", () => {
    selectedRouteShort = "";
    $("route-search").value = "";
    render();
  });
  header.append(heading, clear);
  const list = element("ul", "", "variant-list");
  for (const route of group.variants.values()) list.append(element("li", route.long || "Route endpoints unavailable"));
  const busTitle = element("h3", `Live buses (${group.buses.length})`);
  const vehicles = element("div", "", "route-vehicles");
  for (const bus of group.buses.slice(0, 40)) {
    const status = simulatedBreakdowns.has(bus.id) ? " · BREAKDOWN (SIMULATED)" : ` · ${ageLabel(Number(bus.vehicle.timestamp || 0))}`;
    const button = element("button", `${busLabel(bus)}${status}`, "vehicle-result");
    button.addEventListener("click", () => {
      selectedBusId = bus.id;
      $("bus-search").value = busLabel(bus);
      document.querySelector(".incident-menu").open = true;
      const position = positionFor(bus);
      map.setView([position.latitude, position.longitude], Math.max(map.getZoom(), 16), { animate: true });
      render();
      markers.get(bus.id)?.openPopup();
    });
    vehicles.append(button);
  }
  if (group.buses.length > 40) vehicles.append(element("p", `+ ${group.buses.length - 40} more buses on this route.`, "muted"));
  container.replaceChildren(header, list, busTitle, vehicles);
}

function fillSearchOptions() {
  const input = $("bus-search");
  const query = input.value.trim().toUpperCase();
  const matches = buses.filter(bus => busLabel(bus).toUpperCase().includes(query));
  $("bus-options").replaceChildren(...matches.slice(0, 30).map(bus => {
    const option = document.createElement("option");
    option.value = busLabel(bus);
    const route = bus.vehicle.trip?.routeId;
    option.label = route ? `${busLabel(bus)} · ${route}` : busLabel(bus);
    return option;
  }));
}

function selectBus() {
  const query = $("bus-search").value.trim().toUpperCase();
  const match = buses.find(bus => busLabel(bus).toUpperCase() === query || bus.id.toUpperCase() === query);
  if (!match) {
    const count = buses.filter(bus => busLabel(bus).toUpperCase().includes(query)).length;
    $("search-help").textContent = query.length < 3 ? "Enter at least three characters of the registration number." :
      count ? `${count} matches. Choose a full bus registration from the suggestions.` : "No matching bus in the current live feed.";
    return;
  }
  selectedBusId = match.id;
  document.querySelector(".incident-menu").open = true;
  const pos = positionFor(match);
  map.setView([pos.latitude, pos.longitude], Math.max(map.getZoom(), 16), { animate: true });
  render();
  markers.get(match.id)?.openPopup();
}

function renderSelectedBus(bus) {
  const container = $("selected-details");
  if (!bus) {
    container.replaceChildren(element("p", "Select a bus to see its current feed details.", "empty-detail"));
    updateIncidentControls(null);
    return;
  }
  const v = bus.vehicle || {};
  const position = positionFor(bus);
  const trip = v.trip || {};
  const update = tripFor(bus);
  const route = routeFor(bus);
  const endpoints = routeEndpoints(route);
  const breakdown = simulatedBreakdowns.get(bus.id);
  const routePeers = buses.filter(other => {
    if (other.id === bus.id || !trip.routeId) return false;
    const otherRoute = routeFor(other);
    return route && otherRoute ? otherRoute.short === route.short : other.vehicle.trip?.routeId === trip.routeId;
  });
  const details = document.createElement("dl");
  const fields = [
    ["Bus", busLabel(bus)], ["Route", route?.short || "Not matched to a route"],
    ["Route endpoints", endpoints ? `${endpoints[0]} ↔ ${endpoints[1]} (direction not supplied)` : route?.long || "Unavailable for this trip"],
    ["Service status", breakdown ? "Breakdown simulated · bus held at this position" : "Position from live feed"],
    ["Current position", `${position.latitude.toFixed(5)}, ${position.longitude.toFixed(5)}`],
    ["Heading", Number.isFinite(position.bearing) ? `${Math.round(position.bearing)}° ${compassDirection(position.bearing)}` : "Unavailable"],
    ["Next stop", stopName(v.stopId)],
    ["Position updated", breakdown ? `Stopped ${ageLabel(Math.floor(breakdown.startedAt / 1000))}` : ageLabel(Number(v.timestamp || 0))]
  ];
  if (Number.isFinite(position.speed) && !breakdown) fields.splice(5, 0, ["Speed", `${(position.speed * 3.6).toFixed(1)} km/h`]);
  for (const [name, value] of fields) {
    const term = element("dt", name), description = element("dd", value);
    details.append(term, description);
  }
  const title = element("h3", "Upcoming stops & ETA");
  const stopList = element("ol", "", "stop-list");
  const updates = update?.stopTimeUpdate || [];
  for (const stop of updates.slice(0, 10)) {
    const label = stopName(stop.stopId);
    stopList.append(element("li", `${label} · ${stopEta(stop)}`));
  }
  if (!updates.length) stopList.append(element("li", "No upcoming stop ETAs in the live feed."));
  const peersTitle = element("h3", `Other buses on this route (${routePeers.length})`);
  const peers = element("ul", "", "peer-list");
  for (const peer of routePeers.slice(0, 5)) {
    const state = simulatedBreakdowns.has(peer.id) ? " · BREAKDOWN (SIMULATED)" : ` · ${ageLabel(Number(peer.vehicle.timestamp || 0))}`;
    const item = element("li", `${busLabel(peer)}${state}`);
    item.addEventListener("click", () => {
      $("bus-search").value = busLabel(peer);
      selectBus();
    });
    peers.append(item);
  }
  if (!routePeers.length) peers.append(element("li", "No other current buses matched to this route."));
  container.replaceChildren(details, title, stopList, peersTitle, peers);
  $("search-help").textContent = routePeers.length
    ? `Showing this physical bus only. ${routePeers.length} other feed vehicle(s) are on the same route.`
    : "Showing this physical bus and its live feed details.";
  updateIncidentControls(bus);
}

function updateIncidentControls(bus = buses.find(item => item.id === selectedBusId)) {
  const selected = bus && bus.id === selectedBusId ? bus : null;
  const incident = selected ? simulatedBreakdowns.get(selected.id) : null;
  $("simulate-breakdown").disabled = !selected || Boolean(incident);
  $("clear-breakdown").hidden = !incident;
  if (!selected) {
    $("incident-help").textContent = "Select a bus by route or registration, then simulate its breakdown.";
  } else if (incident) {
    $("incident-help").textContent = `${busLabel(selected)} is held at its last reported position. This is a local simulation; the live feed itself is unchanged.`;
  } else {
    $("incident-help").textContent = `Selected: ${busLabel(selected)}. The simulation will hold it at its last reported position.`;
  }
}

function compassDirection(degrees) {
  return ["N", "NE", "E", "SE", "S", "SW", "W", "NW"][Math.round(degrees / 45) % 8];
}

function render() {
  const center = map.getCenter();
  const bounds = map.getBounds();
  const candidates = ($("show-live-buses").checked ? buses : []).map(bus => {
    const position = positionFor(bus);
    if (!Number.isFinite(position.latitude) || !Number.isFinite(position.longitude)) return null;
    if (!bounds.contains([position.latitude, position.longitude])) return null;
    const route = routeFor(bus);
    const isSelectedRoute = selectedRouteShort && route?.short.toUpperCase() === selectedRouteShort.toUpperCase();
    return { ...bus, position, distance: map.distance(center, [position.latitude, position.longitude]), isSelectedRoute };
  }).filter(Boolean).sort((a, b) => a.distance - b.distance);
  const nearby = candidates.slice(0, 100);

  layer.clearLayers();
  markers = new Map();
  const rows = [];
  for (const bus of nearby) {
    const position = bus.position;
    const timestamp = Number(bus.vehicle.timestamp || 0);
    const bearing = Number.isFinite(position.bearing) ? position.bearing : 0;
    const route = routeFor(bus);
    const routeActive = Boolean(selectedRouteShort && route?.short.toUpperCase() === selectedRouteShort.toUpperCase());
    const vehicleSelected = bus.id === selectedBusId;
    const brokenDown = simulatedBreakdowns.has(bus.id);
    const markerClass = brokenDown ? "broken-down" : vehicleSelected ? "selected" : routeActive ? "route-active" : selectedRouteShort ? "route-dim" : "";
    const marker = L.marker([position.latitude, position.longitude], {
      icon: L.divIcon({
        className: "bus-marker",
        html: `<span class="bus-arrow ${markerClass}" data-route="${brokenDown ? "BREAKDOWN" : routeActive ? route.short : ""}" style="--bearing:${bearing}deg" aria-label="${brokenDown ? "Simulated breakdown" : route?.short || "Bus"} heading ${compassDirection(bearing)}"></span>`,
        iconSize: brokenDown ? [64, 54] : vehicleSelected ? [42, 42] : routeActive ? [56, 54] : [26, 26],
        iconAnchor: brokenDown ? [32, 32] : vehicleSelected ? [21, 21] : routeActive ? [28, 32] : [13, 13]
      }),
      title: `${busLabel(bus)}${brokenDown ? " · breakdown simulated" : ""}`
    }).bindPopup(popup(bus));
    marker.on("click", () => {
      selectedBusId = bus.id;
      $("bus-search").value = busLabel(bus);
      document.querySelector(".incident-menu").open = true;
      renderSelectedBus(bus);
      const icon = marker.getElement()?.querySelector(".bus-arrow");
      icon?.classList.remove("route-active", "route-dim");
      icon?.classList.add("selected");
    });
    marker.addTo(layer);
    markers.set(bus.id, marker);
    rows.push({ bus, marker, timestamp });
  }

  $("near-count").textContent = String(nearby.length);
  const body = $("bus-rows");
  body.replaceChildren();
  if (!rows.length) {
    const row = body.insertRow();
    const cell = row.insertCell(); cell.colSpan = 4;
    cell.textContent = "No buses in the current map view. Pan or choose another area.";
  } else {
    for (const { bus, marker, timestamp } of rows.slice(0, 60)) {
      const row = body.insertRow();
      row.insertCell().textContent = busLabel(bus);
      row.insertCell().textContent = routeFor(bus)?.short || "—";
      row.insertCell().textContent = ageLabel(timestamp);
      row.insertCell().textContent = stopName(bus.vehicle.stopId);
      row.addEventListener("click", () => { $("bus-search").value = busLabel(bus); selectBus(); });
    }
  }
  renderSelectedBus(buses.find(bus => bus.id === selectedBusId));
  renderRouteSearch();
  renderRouteDetails();
  updateRecoveryControls();
  renderStopLayer();
}

function recalcSimBuses(){
  simulationLayer.clearLayers();
  for(const bus of simBuses){
    const route=[];
    for(let leg=1;leg<bus.stops.length;leg++){
      const [a,b]=[bus.stops[leg-1],bus.stops[leg]];
      if(!cEngine.bmtc_web_bus_route_between(a[0],a[1],b[0],b[1]))continue;
      for(let i=0;i<cEngine.bmtc_web_bus_path_count();i++){
        const n=cEngine.bmtc_web_bus_path_node(i),p=[cEngine.bmtc_web_road_lat(n)/1e6,cEngine.bmtc_web_road_lon(n)/1e6];
        if(!route.length||route.at(-1)[0]!==p[0]||route.at(-1)[1]!==p[1])route.push(p);
      }
    }
    if(route.length<2)continue;
    L.polyline(route,{color:"#2778ef",weight:4,opacity:.82,dashArray:"8 6"}).addTo(simulationLayer);
    const icon=L.divIcon({className:"sim-bus-icon",html:`<span style="display:grid;place-items:center;width:58px;height:26px;border:2px solid white;border-radius:14px;background:#1767d2;color:white;font:900 10px Segoe UI,sans-serif;box-shadow:0 1px 6px #06121a">${bus.id}</span>`,iconSize:[58,26],iconAnchor:[29,13]});
    const marker=L.marker(route[0],{icon}).bindTooltip(`${bus.id} · SIMULATED`).addTo(simulationLayer);
    let i=0;const timer=setInterval(()=>{if(!marker._map){clearInterval(timer);return;}i=(i+1)%route.length;marker.setLatLng(route[i]);},650);
  }
}

function drawClosurePath(){
  closedRoadLayer.clearLayers();const path=[];
  for(let i=0;i<cEngine.bmtc_web_closure_path_count();i++){const n=cEngine.bmtc_web_closure_path_node(i);path.push([cEngine.bmtc_web_road_lat(n)/1e6,cEngine.bmtc_web_road_lon(n)/1e6]);}
  if(path.length>1)L.polyline(path,{color:"#ef4444",weight:9,opacity:.9}).addTo(closedRoadLayer);
  $("clear-road-block").disabled=path.length<2;recalcSimBuses();
}

map.on("click",event=>{
  if(!selectingClosure)return;closurePoints.push([event.latlng.lat,event.latlng.lng]);
  if(closurePoints.length===1){$("simulation-help").textContent="Start point selected. Click the other end of the road section.";return;}
  selectingClosure=false;$("block-road-mode").textContent="Block a road";
  if(cEngine.bmtc_web_block_road_between(...closurePoints[0],...closurePoints[1])){$("simulation-help").textContent="Road blocked. Simulated buses have recalculated their routes.";drawClosurePath();}
  else $("simulation-help").textContent="No bus-accessible road found between those points. Try a nearby road.";
  closurePoints=[];
});
async function startRoadClosureSelection() {
  const button = $("block-road-mode");
  if (!cStreetReady) {
    button.disabled = true;
    $("simulation-help").textContent = "Loading the city street graph into the C engine…";
    try {
      await ensureCRecoveryEngine();
    } catch (error) {
      $("simulation-help").textContent = `Street graph could not be loaded: ${error.message}`;
      button.disabled = false;
      return;
    }
    button.disabled = false;
  }
  if (!simRoutesReady) { recalcSimBuses(); simRoutesReady = true; }
  selectingClosure = !selectingClosure;
  closurePoints = [];
  if (selectingClosure) { $("show-live-buses").checked = false; render(); }
  button.textContent = selectingClosure ? "Cancel selection" : "Block a road";
  $("simulation-help").textContent = selectingClosure
    ? "Click the start and end of a road section."
    : "Click “Block a road”, then choose two points. Blue buses are simulated.";
}
$("block-road-mode").addEventListener("click", startRoadClosureSelection);
$("clear-road-block").addEventListener("click",()=>{cEngine.bmtc_web_clear_road_closures();closedRoadLayer.clearLayers();$("clear-road-block").disabled=true;$("simulation-help").textContent="Road reopened. Simulated buses returned to normal routes.";recalcSimBuses();});

async function refresh() {
  if (requestInFlight) return;
  requestInFlight = true;
  $("refresh").disabled = true;
  $("feed-state").classList.remove("error");
  $("feed-state").textContent = "Updating positions…";
  try {
    const [statusResponse, vehicleResponse, tripResponse] = await Promise.all([
      fetch(`${FEED}status.json`, { cache: "no-store" }),
      fetch(`${FEED}vehicle_positions.json`, { cache: "no-store" }),
      fetch(`${FEED}trip_updates.json`, { cache: "no-store" })
    ]);
    if (!statusResponse.ok || !vehicleResponse.ok || !tripResponse.ok) throw new Error(`Feed request failed (${statusResponse.status}/${vehicleResponse.status}/${tripResponse.status})`);
    const [status, feed, tripFeed] = await Promise.all([statusResponse.json(), vehicleResponse.json(), tripResponse.json()]);
    buses = (feed.entity || []).filter(entity => entity.vehicle?.position).map(entity => ({ id: entity.id, vehicle: entity.vehicle }));
    trips = new Map((tripFeed.entity || []).filter(entity => entity.tripUpdate?.trip?.tripId)
      .map(entity => [entity.tripUpdate.trip.tripId, entity.tripUpdate]));
    liveBusesByTrip = new Map();
    for (const bus of buses) {
      const tripId = bus.vehicle?.trip?.tripId;
      if (!tripId) continue;
      const previous = liveBusesByTrip.get(tripId);
      if (!previous || Number(bus.vehicle.timestamp || 0) > Number(previous.vehicle.timestamp || 0)) liveBusesByTrip.set(tripId, bus);
    }
    $("vehicle-count").textContent = Number(status.vehicles || buses.length).toLocaleString();
    const newest = Number(status.newest_fix || status.feed_time || feed.header?.timestamp || 0);
    const age = Math.max(0, Math.floor(Date.now() / 1000 - newest));
    $("freshness").textContent = ageLabel(newest);
    $("feed-detail").textContent = `Mirror status: ${status.on_trip ?? "?"} on trip · ${status.trip_updates ?? "?"} trip updates · newest source fix ${age}s old. Feed generated ${status.generated_iso || "time not supplied"}.`;
    $("feed-state").textContent = age > 180 ? `Feed is stale (${ageLabel(newest)}).` : `Feed updated · ${ageLabel(newest)} newest fix`;
    if (age > 180) $("feed-state").classList.add("error");
    render();
    if (selectedBusId && !buses.some(bus => bus.id === selectedBusId)) {
      selectedBusId = "";
      renderSelectedBus(null);
      $("search-help").textContent = "Selected bus is no longer present in the current feed.";
    }
  } catch (error) {
    $("feed-state").textContent = `Could not load BMTC feed: ${error.message}`;
    $("feed-state").classList.add("error");
  } finally {
    requestInFlight = false;
    $("refresh").disabled = false;
  }
}

async function loadRouteCatalog() {
  const [routeResponse, stopResponse, stopRows] = await Promise.all([
    fetch("routes.json", { cache: "no-cache" }),
    fetch("stops.json", { cache: "no-cache" }),
    inflateJsonGzip("stops-map.json.gz")
  ]);
  if (!routeResponse.ok) throw new Error(`Route catalog request failed (${routeResponse.status})`);
  if (!stopResponse.ok) throw new Error(`Stop-name catalog request failed (${stopResponse.status})`);
  const [catalog, stopCatalog] = await Promise.all([routeResponse.json(), stopResponse.json()]);
  routesById = new Map(catalog.map(route => [route.id, route]));
  stopsById = new Map(stopCatalog.map(stop => [String(stop.id), stop.name]));
  staticStops = stopRows.map(row => ({ id: String(row[0]), name: stopsById.get(String(row[0])) || row[1], lat: Number(row[2]), lon: Number(row[3]), parentId: String(row[4] || "") }));
  buildStopIndexes();
  $("route-search-help").textContent = `Loaded ${routesById.size.toLocaleString()} routes and ${staticStops.length.toLocaleString()} mapped stops. Timetable and C routing data load when needed.`;
  $("destination-help").textContent = `Search ${staticStops.length.toLocaleString()} BMTC stops. The C engine searches the city street graph and timetable when you request recovery options.`;
  render();
}

function simulateBreakdown() {
  const bus = buses.find(item => item.id === selectedBusId);
  if (!bus || simulatedBreakdowns.has(bus.id)) return;
  const position = bus.vehicle?.position || {};
  if (!Number.isFinite(position.latitude) || !Number.isFinite(position.longitude)) return;
  simulatedBreakdowns.set(bus.id, {
    latitude: position.latitude,
    longitude: position.longitude,
    startedAt: Date.now()
  });
  recoveryChoices = [];
  recoveryLayer.clearLayers();
  $("journey-legend").hidden = true;
  document.querySelector(".recovery-panel").scrollIntoView({ behavior: "smooth", block: "nearest" });
  render();
  markers.get(bus.id)?.openPopup();
}

function clearBreakdown() {
  if (!selectedBusId) return;
  simulatedBreakdowns.delete(selectedBusId);
  recoveryChoices = [];
  recoveryLayer.clearLayers();
  $("journey-legend").hidden = true;
  render();
}

$("area").addEventListener("change", event => { userMovedMap = true; map.setView(areas[event.target.value], 13); });
$("refresh").addEventListener("click", refresh);
$("simulate-breakdown").addEventListener("click", simulateBreakdown);
$("clear-breakdown").addEventListener("click", clearBreakdown);
$("destination-stop").addEventListener("input", suggestDestinationStops);
$("destination-stop").addEventListener("keydown", event => { if (event.key === "Enter") findJourneyOptions(); });
$("find-recovery").addEventListener("click", findJourneyOptions);
$("route-search").addEventListener("input", renderRouteSearch);
$("route-search").addEventListener("keydown", event => {
  if (event.key === "Enter") {
    const group = routeGroup($("route-search").value);
    if (group) selectRoute(group.short);
  }
});
$("bus-search").addEventListener("input", fillSearchOptions);
$("bus-search").addEventListener("change", selectBus);
$("bus-search").addEventListener("keydown", event => { if (event.key === "Enter") selectBus(); });
$("find-bus").addEventListener("click", selectBus);
$("show-stops").addEventListener("change", renderStopLayer);
$("show-live-buses").addEventListener("change", render);
map.on("dragstart", () => { userMovedMap = true; });
map.on("zoomstart", () => { userMovedMap = true; });
map.on("moveend", render);
requestUserLocation();
refresh();
loadRouteCatalog().catch(error => {
  $("route-search-help").textContent = `Route numbers could not be loaded: ${error.message}`;
});
window.setInterval(refresh, 30000);
