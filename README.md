# BMTC Live Disruption Recovery Prototype

A separate website prototype for exploring passenger options when a BMTC bus is simulated as broken down. The passenger enters a destination bus stop; the system compares walking with currently available scheduled bus trips and returns a walk-only, direct-bus, or one-transfer option. The fastest choice is marked, including walking when it is quicker than riding.

## Two-layer route engine

The decision engine is written in C17 and compiled to WebAssembly. The browser handles the map, BMTC feed requests, GTFS parsing, and user interface. It normalizes street and timetable data and passes it to C; route search and ETA comparison run in C.

1. **Street layer:** A directed adjacency-list graph derived from OpenStreetMap roads and footways. Edges have length, access flags, and a rough bus speed. C runs Dijkstra with the project Fibonacci min-heap to find pedestrian access from the breakdown point to nearby boarding stops and to calculate a walk-only path to the destination. This layer also has separate bus-speed weights and road-closure flags for future detour calculations.
2. **Transit layer:** GTFS trips become time-ordered stop-to-stop connections. C uses a Connection Scan Algorithm to find the earliest direct or one-transfer bus arrival after accounting for walking to the first stop. GTFS parent stations are used to permit same-station transfers. Live trip updates are used when present; otherwise the published timetable supplies times.

Walking is always considered as a complete journey, not just a pre-bus access leg. Options are sorted by estimated total arrival time, so the interface does not force passengers to take a bus.

### Current model and limits

- The included street graph covers Bengaluru city and surrounding approaches (actual OSM node extent: about 12.756–13.219 latitude, 77.406–77.874 longitude). It now supports walking access and walk-only routing across the city-scale graph; a location outside this extent may not produce a walking route.
- Startup opens around Majestic and requests browser location permission; if location is unavailable or declined, it stays around Majestic. Bus markers are created only for buses inside the current viewport, with a 100-marker cap. Stop locations use a spatial grid, and visible stops are grouped until the map is zoomed in. The large street graph and full timetable are loaded only when a user requests recovery options or starts a road-closure simulation.
- Street edge travel time is a model: walking assumes 1.2 m/s, and bus speeds are estimated from OSM road class or `maxspeed`. It is not a live traffic forecast.
- Transit options are limited to direct journeys and one transfer. Transfer walking between different stops is not modeled; transfers are allowed at the same GTFS parent station.
- GTFS route shape geometry is not matched to street edges yet, so bus legs are presented by stop sequence. Street road-closure flags and bus-speed routing are exposed in C, but the current incident UI only simulates a bus breakdown; it does not yet use road closures to update transit schedules.
- Live position and trip-update data come from an unofficial third-party mirror. A scheduled trip is not proof that a specific bus is nearby, running, or has seats. Passenger crowding, capacity, fares, accessibility, and operator dispatch are not modeled.
- Map tiles are fetched from OpenStreetMap separately from the downloaded graph. OSM attribution is retained. The graph export uses OSM data and is distributed under ODbL terms.
- The browser map requests only the tiles in the visible viewport from the exact `https://tile.openstreetmap.org/{z}/{x}/{y}.png` endpoint, sends a normal referer, and leaves tile caching to the browser. It does not prefetch city tiles. Follow the [OpenStreetMap tile usage policy](https://operations.osmfoundation.org/policies/tiles/) if changing the map layer or deploying the site.

## Run the website locally

1. Extract the ZIP file.
2. Open PowerShell or Command Prompt in the extracted `bmtc-prototype` folder (the folder containing `index.html`).
3. Start the local web server:

```powershell
python -m http.server 8766 --bind 127.0.0.1
```

4. Open <http://127.0.0.1:8766/> in a current browser.
5. To stop the server, return to the terminal and press `Ctrl+C`.

Python 3 and an internet connection are required. The site uses the connection for the OpenStreetMap basemap, Leaflet library, and BMTC live feed. The compiled C engine and runtime datasets are included, so running the website does not require a C compiler or map API key. Location access is optional; if declined, the map opens around Majestic.

## Rebuild the C WebAssembly engine

Install Zig (the tested build used Zig 0.15.2) and run from this directory:

```powershell
zig cc -target wasm32-wasi -mexec-model=reactor -std=c17 -O2 -DNDEBUG '-Wl,--export-memory' bmtc_bridge.c bmtc_engine.c fib_heap.c -lm -o bmtc-engine.wasm
```

`bmtc_bridge.c` exports a small C ABI for loading graph and stop data, querying route options, and returning the chosen walking path. The Fibonacci heap implementation is included in this folder so the prototype source can be rebuilt independently.

## Rebuild source data

The compressed `transit-index.json.gz`, its lightweight `stops-map.json.gz` sidecar, and `street-network.json.gz` are included. Refresh the GTFS data using:

```powershell
Invoke-WebRequest https://maps.reclaim.city/gtfs/bengaluru.zip -OutFile bengaluru-gtfs.zip
python build_gtfs_index.py bengaluru-gtfs.zip transit-index.json
python -c "import gzip,shutil; f=open('transit-index.json','rb'); g=gzip.open('transit-index.json.gz','wb',compresslevel=9); shutil.copyfileobj(f,g); g.close(); f.close()"
Remove-Item bengaluru-gtfs.zip,transit-index.json
```

`build_gtfs_index.py` also writes `stops-map.json.gz`, which lets the map show stops without downloading/parsing all timetable trips at startup.

The Bengaluru street graph was created from an Overpass OpenStreetMap extract. The raw extract is intentionally ignored by Git because it is large; the generated `street-network.json.gz` is included. To rebuild from a fresh extract, use an Overpass query covering a broad Bengaluru bounding box (the current extract was requested for 12.82–13.18 N, 77.44–77.82 E; OSM returns the complete geometry of intersecting road ways), save the response as `bengaluru-city-osm.json`, then run:

```powershell
python build_street_graph.py bengaluru-city-osm.json street-network.json.gz
```

The graph builder keeps walkable street edges, applies one-way/access tags, derives coverage bounds from the output nodes, and writes separate walk and bus mode flags. Bus speed is a configurable road-class estimate. The source extract is around 110 MB, so retain it locally rather than adding it to Git; the compact graph export is the runtime asset.

## Data and algorithm references

- [Bengaluru GTFS Realtime feed listing and usage notes](https://github.com/reclaimchennai/India_GTFS)
- [Bengaluru static GTFS route catalogue](https://maps.reclaim.city/gtfs/bengaluru.zip)
- [GTFS Realtime specification](https://gtfs.org/documentation/realtime/reference/)
- [BMTC stop-name data source](https://github.com/Vonter/bmtc-gtfs/tree/main/csv)
- [Connection Scan Algorithm paper](https://i11www.iti.kit.edu/extra/publications/dpsw-isftr-13.pdf)
- [OpenStreetMap tile usage policy](https://operations.osmfoundation.org/policies/tiles/)
- [OpenStreetMap attribution and licence](https://www.openstreetmap.org/copyright)
