# Flive

Flive is a live map of the air traffic around Boston Logan (KBOS), New York JFK and
London Heathrow, plus most of the rest of the world when you zoom out. Click a plane
and you get its details; over the three airports you also get arrival and departure
lists with predicted landing times and runways.

I built it to compare what actually happens at Logan with an optimized landing
sequence: how much time arrivals lose, and how much of it a scheduler could win
back. The results are further down and on the site's Results page.

Live at **https://flivemap.vercel.app**. It's still a work in progress (see the
roadmap at the end).

## How it works

![Flive system architecture](docs/architecture.svg)

Left to right: outside data comes into the server, the server sends it to the website.
Underneath, the offline pipeline turns the logged traffic into the trained models the
server loads and the `results.json` the Results page shows. The picture is drawn by
`scripts/draw_architecture.py`.

One server polls the data provider and broadcasts to every connected browser, so
the number of viewers never affects API usage. Browsers never call the provider
directly.

The server polls [adsb.fi open data](https://github.com/adsbfi/opendata) every 5 s
for aircraft within 40 nm of Logan and logs a snapshot every 15 s. adsb.fi, adsb.lol
and similar aggregators share readsb's JSON format, so `adsb_feed.py` works with any
of them if you change `ADSB_URL` (and `ADSB_API_KEY` if needed).

I originally planned to use adsb.lol, but without a key it allows 500 requests per
day, and polling every 5 s needs about 17,000. adsb.fi's public endpoint allows 1
request per second without a key.

## Run it locally

You need Python 3.11 and Node 20+.

```powershell
python -m pip install -r requirements.txt
copy .env.example .env      # optional: defaults work without any keys
cd frontend; npm install; npm run build; cd ..
python scripts/build_aircraft_db.py   # optional: aircraft types/registrations (~25 MB, re-run weekly)
python -m uvicorn server:app
```

Then open http://127.0.0.1:8000. FastAPI serves the built React app from
`frontend/dist`.

For frontend work with hot reload, keep the server running, run
`cd frontend; npm run dev` in a second terminal and open http://localhost:5173 (Vite
forwards `/ws` to the server).

Ask Flive (the chat) is an experiment and is off by default. To try it, set
`ASK_FLIVE=on` in `.env`, install [Ollama](https://ollama.com), then
`ollama pull qwen3:8b` (or set `OLLAMA_MODEL` to another model with tool calling).
If you switch it on without Ollama, the chat panel shows "offline".

## Deploying

The `Dockerfile` builds the React app and runs the server in one container
(`docker build -t flive .` then `docker run -p 7860:7860 flive` to try it locally).
It needs the trained models in `data/models/` (gitignored), and downloads the
aircraft lookup table at build time instead of shipping it. It idles at about
225 MB of memory and a quarter of a CPU core.

The server has to stay running to keep polling, so hosts that only run code per
request (Vercel, Netlify) can't host it, and free tiers that sleep after a few idle
minutes would stop the live tracking. So the live site is split in two.

The server runs on an Oracle Cloud Always Free VM (E2.1.Micro, Ubuntu 24.04): the
container sits behind Caddy, which gets the HTTPS certificate on an sslip.io name
(`deploy/docker-compose.yml`, `deploy/Caddyfile`). Both restart on their own, and a
cron job deletes snapshot logs older than a week. The VM serves the whole site too,
at https://129-80-140-192.sslip.io.

The pages are on Vercel, which builds `frontend/` (Root Directory `frontend`,
settings in `frontend/vercel.json`) and serves it at https://flivemap.vercel.app.
Vercel forwards `/api/*` to the VM, but it can't forward WebSockets, so the live
feed's WebSocket goes to the VM directly (`VITE_WS_URL`).

To update the server after a code change or a retrain, commit, then from the laptop:

```bash
bash scripts/ship_vm.sh ubuntu@129.80.140.192 oracle.key   # code (HEAD) + models, rebuild
```

That runs `deploy/vm_setup.sh`, which installs Docker, opens ports 80/443 in the
VM's firewall and adds swap on small VMs. On Oracle you also have to open 80 and 443
in the subnet's security list. Vercel redeploys the pages on every push.

There's also `scripts/deploy_space.py USER/flive`, which uploads the tracked files
plus the models to a Hugging Face Docker Space, with `deploy/space_README.md` as its
config. Docker Spaces now need a Hugging Face PRO subscription, so I keep it as an
option but don't use it.

## Results page

`/results.html` ("Results" in the map's top bar) shows the findings from the
analysis sections below as charts: time lost per arrival (by traffic and by hour),
logged vs. first-come vs. optimizer, and the transfer-controller curves. Each chart
has a hover readout, keyboard focus and a "Show the numbers" table. The page reads
`frontend/public/results.json` (12 KB, committed), so a deployed site doesn't need
any of the raw history. After re-running `time_lost.py`, `scheduler.py` or
`transfer.py`, rebuild it with:

```powershell
python scripts/export_results.py
cd frontend; npm run build
```

## Frontend

React + TypeScript (Vite) with [MapLibre GL](https://maplibre.org). The basemap is
vector tiles from [OpenFreeMap](https://openfreemap.org) (free, no API key),
recolored to slate greys in `frontend/src/basemap.ts`, and it turns into a globe
when you zoom out. The map tilts and rotates (3D button or right-drag), with
buildings extruded from the tiles' `render_height` from zoom 13 and a flat sky with
fog toward the horizon (`add3D` in `basemap.ts`). Tilted, each airborne plane becomes
a low-poly 3D model at its real altitude, with a thin stem down to its flat icon, which
stays as a grey shadow. The models are [deck.gl](https://deck.gl) `SimpleMeshLayer`s in
interleaved mode (drawn inside MapLibre's pass, so buildings hide them), loaded only on
the first tilt. The meshes (airliner, widebody, four-engine, bizjet, light plane,
helicopter, picked from the ICAO type code and ADS-B category) are built procedurally
in `aircraft3d.ts`, so there are no model files. ADS-B carries no attitude, so
`planes3d.ts` estimates it: yaw = track, pitch = flight-path angle atan(vertical rate /
ground speed) + 2°, and roll = coordinated-turn bank atan(V·ω/g) from the change in
track between reports, all eased over ~1 s. deck.gl 9.4 still reads MapLibre's
removed private `map.transform`, so a tiny getter shim supplies its height. A followed
plane stays in view by aiming the camera at the ground point beneath it along the view
direction, with zoom capped so the camera never drops below the plane. The UI uses IBM Plex fonts, a slate/blue palette and flat panels.
Aircraft are GPU symbol layers (one recolorable plane icon rotated by track), so
thousands of planes worldwide stay smooth.

Planes glide between updates by dead reckoning from speed and track (Boston every
0.5 s capped at 20 s, the world every 1 s capped at 120 s), and stale aircraft fade.
Clicking a plane opens a detail panel and draws a dashed trail of its recent
positions, which the browser keeps since page load.

The flight list follows the map. "In view" lists every plane on screen (Boston feed
plus worldwide), nearest to the map centre first, with positions like "12 nm NE of
JFK" from the nearest airport. The "Logan arrivals/departures" tabs and Logan stats
only appear when the map is over Boston. Search finds flights, airlines, types and
airports (IATA/ICAO code, name or city), and pressing Enter on an exact airport code
flies the map there. The pill in the top bar shows the airport at the middle of the
map.

"Inbound", "On approach" and "Departing" are estimates from distance, track and
vertical rate relative to Logan (`frontend/src/status.ts`). Planes elsewhere get
motion-only labels (Climbing, Descending, Cruising). The arrival/departure
detection and runway/landing-time predictions are covered further down.

All provider text is rendered as text (React escaping, and `setText` rather than
`setHTML` for map popups), and the server already strips callsigns to `[A-Z0-9-]`.
Altitudes are corrected for local air pressure (see "Altitudes").

`/about.html` explains the project in plain language, with collapsible technical
details for developers.

### Following a plane

The map refreshes Logan every 5 s and JFK/Heathrow every 10 s. When you follow a
plane (select it; following is on by default), the server also asks adsb.fi for
just that plane about every 2 s and pushes it to your page as a `track` message.
One request serves everyone following the same plane, and up to 4 different
followed planes take turns. This shares adsb.fi's 1 request/s budget with the area
feeds, which keep their own pace. Between updates the map glides the plane along
its speed and heading, on the ground too (taxiing above ~3 kt, at most 4 s ahead,
because taxiing planes turn often), and slides it to each new fix instead of
jumping.

In practice a followed airborne plane got a fresh position (0-0.4 s old) every
1.2-3.6 s, about 2 s on average. Parked planes barely transmit, so their position
can be 15-30 s old however often I ask, and ground coverage near the gates varies by
airport. With a custom `ADSB_URL` provider this stays off unless `ADSB_HEX_URL`
gives its single-aircraft endpoint.

## Going worldwide

Flive started as a 40 nm circle around Logan with about 15 aircraft. It now shows
every aircraft OpenSky tracks worldwide, typically 5,000-6,000 at the quietest hour
in this coverage (measured at ~06:30 UTC) and more at peak, and the detailed Boston
view is still there. Getting that to work on free data and one small server came
down to a few decisions.

**Two feeds at two speeds.** Boston keeps adsb.fi every 5 s (its keyless limit is
1 request/s). The rest of the world comes from OpenSky's `/states/all`, the only
free source with a whole-planet snapshot in one request. Each global call costs 4
credits of a 4,000/day budget, so `world_feed.poll_interval()` waits 90 s between
calls with an account (15 min anonymously). Everything Logan-specific (statuses,
landing order, logs, predictions) stays on the fast feed.

| | Boston | World |
|---|---|---|
| Source | adsb.fi (readsb JSON) | OpenSky `/states/all` |
| Refresh | 5 s | 90 s (900 s anonymous) |
| Size per fetch | ~5 KB, ~15 aircraft | ~675 KB, ~5,200 aircraft |
| Logged | every 15 s (~30 MB/day) | never (would be ~4 GB/day at 15 s) |
| Type / registration | yes | no (OpenSky doesn't send them) |

**One poller for everyone.** Only the server talks to data providers, so a thousand
visitors cost adsb.fi and OpenSky exactly as much as one.

**Each page only gets its own map view.** The world snapshot goes into a 5° grid
index (built in ~16 ms for 5,000 aircraft; area queries take well under a
millisecond). The page sends its visible bounds over the WebSocket and gets back
rows from a box 25% larger than the screen, so short pans don't run off the data.
They come as compact arrays plus a field list, which is 4.6× smaller than JSON
objects (about 70 bytes per aircraft). Zoomed out there's a cap of 2,000 rows,
thinned round-robin across grid cells so every region keeps planes, airborne first.
The selected plane is always included (`keep`), so it never vanishes when thinned.
A whole-world view is ~140 KB per update instead of ~630 KB of objects, and a
regional view is ~10 KB. Pages that never send a view still get only the Boston
feed.

**Drawing on the GPU.** Leaflet makes one HTML element per plane, which falls over
at thousands. MapLibre draws aircraft as symbol layers: one plane shape stored as a
signed distance field (SDF), recolored and rotated per plane by the GPU. World
planes glide every 1 s capped at 120 s, since their data is ~90 s apart.

**Ask Flive got worldwide tools** (`aircraft_near` any airport or city,
`world_summary` by region, worldwide `get_aircraft`) backed by 3,265 OurAirports
airports. Tool results describe positions relative to the nearest airport, and the
prompt requires a caveat on worldwide counts, so the model doesn't have to guess.

The main limit is coverage. OpenSky relies on volunteer receivers: Europe and North
America are well covered, oceans and much of Africa, Asia and South America much
less, so actual global totals are higher than Flive shows (commercial trackers add
satellite and radar data). World positions can be up to ~90 s old before gliding
takes over. Faster or denser worldwide data would mean running a receiver (feeder
accounts get more credits) or a paid API such as FlyItalyADSB. `world_feed.py` is
one module, so swapping it out wouldn't touch anything else.

Debug endpoints: `GET /api/world/stats`, `GET /api/world?bbox=west,south,east,north`.

## Ask Flive

This is off by default (`ASK_FLIVE=on` in `.env` turns it on) and isn't part of the
core project. The map and the detail panel already answer what people would ask, a
small local model still gets things wrong now and then, and a public deployment
would need a GPU or a paid model. I've kept the code as a working experiment.

It's a chat panel that answers questions about live traffic using a local LLM
(Ollama) with tool calling. The model can't answer from memory: it calls tools that
read the server's in-memory data, writes its reply from those results, and says when
Flive doesn't have the data. The tools are:

- Boston: `traffic_summary`, `list_aircraft`, `landing_sequence`
- Worldwide: `aircraft_near` (any airport or city, optional airline filter),
  `find_airport`, `world_summary` (totals by region, with a coverage caveat)
- Anywhere: `get_aircraft` (Boston feed first, then worldwide; positions are
  described relative to the nearest airport)

Airports come from OurAirports (public domain): `data/airports.csv` holds the 3,265
airports with scheduled service and is rebuilt by `scripts/build_airports.py`.

`ask.py` has the tools, the system prompt, the tool-calling loop (max 4 rounds) and
the Ollama backend. `traffic.py` derives status, distance and airline (it mirrors
`frontend/src/status.ts`). The endpoints are `POST /api/ask` (max 300 chars; 5/min
and 40/hour per IP; one model call at a time) and `GET /api/ask/status`. Answers
render as plain text and list which tools were used.

## Altitudes

ADS-B altitude is barometric pressure altitude, computed for a "standard" day
(29.92 inHg). On a high-pressure morning everything below ~18,000 ft reads too low
(a plane on Logan's runway showed "-400 ft"). `weather.py` downloads every METAR
station's altimeter setting from
[aviationweather.gov](https://aviationweather.gov/data/cache/) every 10 minutes
(~250 KB, ~4,800 stations) and adds `alt_qnh_m`, the pressure altitude corrected
with the nearest station within 100 nm (1 inHg = 1,000 ft, the pilots' rule).
`baro_alt_m` stays raw, so the logs keep the original value, and planes far from any
station (mid-ocean) keep the raw value.

## Aircraft details: type, operator, photo, logo

OpenSky's worldwide feed only has positions, so on its own every plane outside
Boston would be "Unknown type, unknown operator". The server fills that in.

Type and registration: `aircraft_db.py` looks each icao24 up in
`data/aircraft.sqlite`, built by `scripts/build_aircraft_db.py` from
[tar1090-db](https://github.com/wiedehopf/tar1090-db) (Mictronics database + FAA
records, ~600k aircraft). Using SQLite instead of a Python dict keeps memory near
zero, and ~6,000 lookups per world refresh take milliseconds. The file isn't
committed (no explicit licence); only lookup results are shown.

Operator: from the callsign prefix (`DLH415` -> Lufthansa) using the OpenFlights
airline list (`data/airlines.csv`, 5,775 ICAO codes, ODbL), or "Private / general
aviation" when the callsign is just the tail number. A hand-checked
`data/airlines_extra.csv` adds airlines newer than OpenFlights. The database's owner
name is never stored or shown (for private aircraft it's often a person). The build
only keeps an airline code when the owner is an airline ("JETBLUE AIRWAYS CORP" ->
JBU), so an airliner flying under its tail number (positioning or test flights)
still shows its airline and logo.

Aircraft in the FAA privacy programs (PIA/LADD) get their type only, with no
registration and no photo.

Photos: `GET /api/aircraft/{icao24}` asks
[Planespotters.net](https://www.planespotters.net/photo/api) (cached a day, max
1 request/s, 30 lookups/min per visitor). The page shows the thumbnail from
Planespotters' image host with the photographer credit and a link back, as their
terms ask.

Logos: `GET /api/logo/{ICAO}` serves square airline logos from
[Jxck-S/airline-logos](https://github.com/Jxck-S/airline-logos), downloaded once and
cached in `data/logos/`. If there's no logo, the page shows the coloured code badge.

On a live check, 99% of worldwide aircraft got a type and 86% an operator.

## Files

| File | Purpose |
| --- | --- |
| `server.py` | FastAPI app: 5 s poller with backoff, 15 s logging, WebSocket broadcast |
| `adsb_feed.py` | Fetches readsb-format JSON and converts it to Flive's snapshot format (SI units) |
| `frontend/` | React + TypeScript UI: live map (`index.html`) and About page (`about.html`) |
| `ask.py` | Ask Flive: LLM tool-calling loop and tools over the live snapshot |
| `traffic.py` | Derived facts per aircraft (distance, estimated status, airline) |
| `aircraft_db.py` | Type/registration lookup (SQLite) and operator from callsign; enriches both feeds |
| `photos.py`, `logos.py` | Cached Planespotters photo lookup and airline logo cache |
| `weather.py` | Worldwide METAR altimeter settings; pressure-corrected altitudes |
| `events.py` | Landing/takeoff detection with runway assignment from the logs (step 4) |
| `airport_geo.py` | The prediction airports (Logan, JFK, Heathrow): runways, elevation, time zone, nm maths |
| `scripts/build_runways.py` | Builds `data/runways.csv` from OurAirports for those airports |
| `scripts/validate_events.py` | Scores `events.py` against OpenSky's arrival records for an airport |
| `scripts/import_history.py` | Streams adsb.lol daily archives, keeps traces around each prediction airport |
| `dataset.py`, `train_eta.py` | Training rows from detected landings; model training and leave-one-day-out scoring |
| `eta.py` | Live landing-time and runway predictions in the server, one predictor per airport |
| `global_model.py` | Rough landing-time model for any airport (worldwide feed), tested on unseen areas |
| `scripts/overnight.sh` | Unattended run: import more history, retrain every model, re-validate, score |
| `score_predictions.py` | Scores the predictions the live server logged against the landings that followed |
| `arrival_model.py` | "Is it landing here?" classifier per airport, used live to decide who gets a prediction |
| `time_lost.py` | Time each arrival loses inside 40 nm vs. comparable unimpeded flights |
| `scripts/export_results.py` | Collects the analysis reports into `frontend/public/results.json` for the Results page |
| `scheduler.py` | Replays recorded arrivals first come, first served and through an optimizer, and compares the delay with what happened |
| `transfer.py` | "Transfer controller" test: generic models on airports they never saw, plus days of local data |
| `train_runway.py` | Landing/takeoff runway classifiers, scored against "most-used runway" |
| `scripts/build_aircraft_db.py` | Downloads the aircraft DB and the OpenFlights airline list into `data/` |
| `poll_logan.py` | Retired OpenSky poller; its OAuth2 code will be reused for nightly arrival checks |
| `.env.example` | Template for local secrets (`.env` is gitignored) |

## Landing and takeoff detection (step 4)

`python events.py` turns the 15 s logs into events (`data/events.csv`): who landed or
took off, when, and on which runway. These are the labels for the landing-time model
(step 5).

A landing is an airborne -> on-ground change, and a takeoff is the reverse. The
on-ground flag glitches, so single-sample blips are smoothed out first (a plane
rolling out once reported "airborne at 3,650 ft"). After that, every change has to
stick for 60 s, be low/descending (landing) or climbing (takeoff), and be on a Logan
runway. The runway is the one the plane is lined up with: within 25 degrees of its
heading and within 0.35 nm of its extended centreline (from OurAirports threshold
coordinates), so parallel runways like 04L/04R are told apart by position.

Light aircraft that never send an on-ground flag (many Cape Air Cessnas) get an
inferred landing when the track ends low, descending and lined up with a runway while
the logs keep running (`method = lost on final`, wider uncertainty). Rejections are
counted by reason. Most are helicopters at downtown helipads and business jets at
Hanscom, which the runway check correctly ignores.

### History

`python scripts/import_history.py 7` imports past days from
[adsb.lol's open archives](https://github.com/adsblol/globe_history_2026) (ODbL).
Each day is ~3.5 GB worldwide. The script streams it from GitHub without saving it
and keeps only aircraft within 45 nm of each prediction airport
(`data/history/ICAO/YYYY-MM-DD.jsonl.gz`, gitignored; one download serves all of
them). These have positions every few seconds instead of every 15. `events.py` reads
them alongside the live logs, so I didn't have to wait weeks for weeks of labelled
landings.

### Validation

`python scripts/validate_events.py` checks the detector against OpenSky's
`/flights/arrival` records for KBOS. Inside the 9.1 h of logs it could check, it got
97% recall (142 of 147 OpenSky arrivals found) and 100% precision (all 142 detected
landings confirmed). The 5 misses were two touchdowns inside gaps in the old logs, a
helicopter, a low pass and an arrival outside our data. Our touchdown time is a
median 10 s after OpenSky's "last seen".

Re-run on 35 days of history (Oct 17 - Nov 21): 95% recall / 99% precision at Logan
(19,048 OpenSky arrivals), 96% / 100% at JFK (18,862) and 97% / 100% at Heathrow
(21,221).

## Landing-time model (step 5)

The goal is "this plane will land in about 6 minutes (likely 5 to 8)" for every
arrival.

```powershell
python -m pip install -r requirements-ml.txt
python scripts/import_history.py 7    # past week from adsb.lol, all airports in one pass
python events.py KBOS                  # landings and takeoffs with runway
python dataset.py KBOS                 # -> data/models/KBOS_eta_dataset.csv
python train_eta.py KBOS               # -> data/models/KBOS_eta.joblib (the server loads it)
python train_runway.py KBOS            # -> data/models/KBOS_runway.joblib
```

Training rows: every detected landing is walked back 30 minutes, one row every 30 s.
The features are distance and direction from Logan, altitude, speed, vertical rate,
heading vs the runway in use, traffic in the arrival flow and time of day, and the
label is seconds until touchdown. Only information available at that moment is used:
the runway it actually landed on is not a feature, but the runway Logan was using in
the previous 30 minutes is. `dataset.feature_row()` is shared with the live server so
training and serving can't drift.

The model is scikit-learn's `HistGradientBoostingRegressor` (absolute-error loss),
plus 10th/90th percentile models for the "likely" range. The range is widened by a
factor calibrated on held-out days so it holds ~80% of landings.

It's tested leave-one-day-out. Positions 30 s apart are near-duplicates, so a random
split would flatter it. Results on 35 days of Logan traffic (559,167 rows, Oct 17 -
Nov 20, each day predicted by a model that never saw it):

| | overall | 5 min out | 10 min out | 20 min out | within 1 min |
| --- | --- | --- | --- | --- | --- |
| Straight line (distance / speed) | 5.40 min | 1.17 | 5.58 | 13.73 | 30% |
| Straight line x fitted factor | 3.85 min | | | | |
| **Model** | **1.17 min** | **0.36** | **1.13** | **2.57** | **65%** |

The first run, on one week, scored 1.01 min overall. Tripling the data made the
headline worse but the model better: at 5 and 20 minutes out it improved, and the
straight-line baseline got worse by more (4.85 -> 5.51), so the 20-day test set was
simply harder. One held-out day scores 2.4 min on its own, so a small test set
flatters you. Going from 20 to 35 days moved the headline only slightly
(1.19 -> 1.17 min), which suggests the number has settled.

The most important feature is altitude (a plane 15 nm out at 10,000 ft is far from
landing; at 2,000 ft it's nearly down), then where the plane is relative to the
runway in use. In the first run, holding out the one day of northeast-wind landings
(runway 4L/4R) doubled the error. The model only knows the weather it has seen, so
more history helps.

**Live:** `eta.py` keeps 40 minutes of the Boston feed, detects the runway in use
with the same detector, and predicts for aircraft that look like Logan arrivals (not
climbing, not just off the ground, not helicopters). Predictions go out as
`landing_at` / `landing_lo_at` / `landing_hi_at` on each aircraft, show in the detail
panel and the Logan arrivals tab, drive Ask Flive's landing order, and are written to
the logs for scoring. In the first live check, 5 arrivals predicted 2 to 15 minutes
ahead landed 0.2 to 2.6 minutes from the prediction, 4 of 5 inside the likely range.
That check also caught departures getting "predictions" right after liftoff, which
are now excluded.

## Runway prediction

`python train_runway.py` trains two classifiers on the runways `events.py` detected:
which runway an arrival will land on (rows every 30 s over its last 30 minutes) and
which runway a taxiing plane will take off from (rows every 15 s over its last 15
minutes of taxiing). The baseline to beat is "the runway Logan used most in the last
30 minutes". Leave-one-day-out, 35 days:

| | model | baseline |
| --- | --- | --- |
| Landing runway | **94.9%** | 88.8% |
| Takeoff runway (taxiing) | **95.8%** | 93.6% |

The first run on 9 days gave 94.6% / 91.4% vs 88.9% / 88.4%, and 20 days gave
95.6% / 95.0% vs 92.7% / 92.4%. The late-October days added more runway changes,
which hurt the baseline more than the model. Accuracy is highest close to landing or
takeoff: 97.9% in the last 5 minutes, 91.9% at 20-30 minutes out.

My first version only matched the baseline (88%) and was worse far out, picking
runways nobody was using. Three changes fixed that: only runways used in the last 30
minutes can win (`dataset.restrict_to_active`, same rule live), runway use is given
as shares instead of counts, and the plane's position relative to every runway is a
feature, so it can learn which of two active runways it's lined up for. The
probability shown in the app is honest: when the model says over 90% (most of the
time) it's right 95-97% of the time.

Live, `eta.py` adds `landing_runway`/`landing_runway_p` to arrivals and
`takeoff_runway`/`takeoff_runway_p` to planes taxiing out (not ones that just
landed). They show in the detail panel, both Logan tabs and Ask Flive.

## More airports: JFK, Heathrow, and a rough model for everywhere

Everything above was first built for Logan, with Logan's runways hardcoded. Now the
airport is a parameter (`airport_geo.py`: runways from OurAirports, field elevation,
time zone), so the same detector, features and models run for any airport in
`CONFIG`, currently Logan, JFK and Heathrow. One history download feeds all of them.

### Logan, JFK and Heathrow

Each has its own landing-time and runway models, plus its own adsb.fi feed: Logan
every 5 s, the others every 10 s. Requests from all feeds stay at least 1.2 s apart
to respect adsb.fi's 1 request/s limit. The page only receives an airport's feed
while the map is looking at it.

| | Detection vs OpenSky | Landing time (held-out) | Straight line | Landing runway | Takeoff runway |
| --- | --- | --- | --- | --- | --- |
| Logan | 95% recall / 99% precision | 1.17 min | 5.40 | 94.9% (baseline 88.8%) | 95.8% (93.6%) |
| JFK | 96% / 100% | 0.93 min | 5.67 | 91.8% (87.3%) | 97.2% (94.1%) |
| Heathrow | 97% / 100% | 1.29 min | 6.84 | 95.3% (93.2%) | 98.8% (97.5%) |

That's 35 held-out days each (Oct 17 - Nov 21), with detection checked against about
19,000-21,000 OpenSky arrivals per airport. At Heathrow the takeoff-runway baseline
is already ~98%: each mostly uses one departure runway per direction, so there's
little left for a model to add.

### Everywhere else: `global_model.py`

Worldwide, Flive only has OpenSky's 90 s snapshots and doesn't know the runway in
use. This model only uses what one position report says, relative to the airport
the plane seems to be heading for: distance, height above the field, speed, descent,
heading, runway alignment and nearby traffic. The detector works at any airport with
runway data, so the history areas also yield landings at the neighbours (Teterboro,
Westchester, Gatwick, Luton, London City and others, 11 airports in all).

I tested it leave-one-area-out: for example, train on Boston and New York, then
predict London.

| Area never seen in training | Global model | Straight line | Main airport, global vs its own model |
| --- | --- | --- | --- |
| Boston | 1.39 min | 4.46 | 1.39 vs 1.17 |
| New York | 1.21 min | 3.29 | 1.26 vs 0.93 |
| London | 1.41 min | 4.30 | 1.68 vs 1.29 |

It's trained on 2.78 million rows (35 days). So a single model with no local
knowledge gets within about 15-25 seconds of the dedicated ones.

The weak part is working out which airport a plane is going to. A simple rule (lined
up with a runway, otherwise pointed at the airport and on a normal ~3° descent) picks
the right airport 70-82% of the time overall (75% on average) and 99% in the last
five minutes. A classifier trained for this did worse on unseen areas (66% average),
because it learned local habits like "the nearest big airport". A geometry-only
version came close (73%) and won in New York, but not overall. `global_model.py`
picks whichever wins on each retrain, so the server uses the rule, and the page
labels these predictions as rough estimates.

### A bug only live data showed

On the first live Heathrow tab, an easyJet at 500 ft over Gatwick was "landing at
Heathrow in 10 minutes". The training scores couldn't catch this because the models
only ever saw planes that landed. The problem was the live check that decides who is
arriving. `eta.landing_elsewhere()` now rejects planes lined up for, or low near,
another airport. On planes that did land it drops 0% at Heathrow, 0.2% at Logan and 1.5% at
JFK, where a curved approach and LaGuardia's parallel runway headings make it harder.

## Scoring the live predictions

The training scores test the model on past days. `python score_predictions.py ICAO`
tests what the live server actually said before each landing. It reads the
predictions out of the logs, finds the landings in the same logs with
`events.py` (96-97% recall, 100% precision against OpenSky), and compares the two.
`scripts/overnight.sh` runs it for every airport at the end. The report goes to
`data/scores/ICAO.json`.

`python score_predictions.py ICAO --since YYYYMMDD_HHMM` scores only logs started
then or later, e.g. since a new model went live.

Live results, Nov 18-21 (Logan about 3 days, JFK and Heathrow about 2; one prediction
per plane every 30 s, 9,000-20,000 per airport):

| | Landing time | Straight line | 5 / 10 / 20 min out | Likely range held | Landing runway | Landings missed |
| --- | --- | --- | --- | --- | --- | --- |
| Logan | **1.03 min** | 4.79 | 0.23 / 0.68 / 1.58 | 74% | 97.5% | 2.1% |
| JFK | **0.86 min** | 4.46 | 0.28 / 0.83 / 1.35 | 62% | 91.5% | 0.6% |
| Heathrow | **1.20 min** | 6.06 | 0.16 / 0.67 / 1.87 | 76% | 96.4% | 1.1% |

"Missed" means it landed without a prediction at least 5 minutes before. For planes
that were arriving, live accuracy matches the held-out test. The likely range
is too narrow live, worst at JFK (62%, aim 80%); recalibrating it on live data is
still to do.

### Deciding who is arriving

The bigger weakness turned out to be deciding who is arriving. In the first live logs
many planes got a prediction and never landed: 342 at Logan, 808 at JFK and 507 at
Heathrow, against 275 / 191 / 302 that did. That's 26%, 59% and 37% of all
predictions. Most got their first prediction 20-40 nm out and were going to a
neighbour: Bedford, Providence and Manchester near Boston; Newark, Islip, Teterboro
and LaGuardia near JFK; Gatwick, London City and Luton near Heathrow. Others were
light aircraft (under 140 kt) or just passing through. The arrival gate only caught
them near the end, when they lined up for the other airport. The training data never
showed this, because it only contains planes that did land.

The fix is `arrival_model.py`, an "is it landing here?" classifier per airport. It's
trained on every plane within 40 nm and below 18,000 ft above the field, one row per
minute, labelled by whether it landed here within the hour. The features are the
landing-time features, glide path and runway alignment here, whether it's closing on
the airport over the last two minutes, the same for the best-fitting neighbouring
airport, and whether the callsign looks like an airline flight. I tested it
leave-days-out against the old rule on the same rows, with the threshold set so it
finds at least as many arrivals as the rule.

| | Old rule: right / found | Model: right / found | Wrong predictions per actual arrival |
| --- | --- | --- | --- |
| Logan | 76% / 71% | **99% / 91%** | 0.32 -> 0.01 |
| JFK | 47% / 67% | **99% / 97%** | 1.14 -> 0.01 |
| Heathrow | 67% / 74% | **99% / 95%** | 0.50 -> 0.01 |

(35 days, leave-days-out.) The live server uses it at all three airports, and falls
back to the rule if there's no model file.

It works live too. Scoring only the logs since it went live (Nov 20 04:14 to Nov 21
07:09, `--since 20261120_0414`) against the logs before:

| | Planes wrongly predicted to land: before -> after | Landings, after | Landings missed, after |
| --- | --- | --- | --- |
| Logan | 377 -> **3** | 303 | 1.7% |
| JFK | 919 -> **1** | 312 | 1.0% |
| Heathrow | 526 -> **4** | 508 | 1.5% |

Wrong arrivals went from more than one per actual landing (five at JFK) to almost none,
without missing more landings.

## Time lost on arrival

Before building a scheduler I wanted to know how much time arrivals lose.
`python time_lost.py ICAO` measures it using the idea behind EUROCONTROL's
"additional ASMA time". For every landing it takes the time from crossing 40 nm to
touchdown and subtracts an unimpeded time for comparable flights (same entry
direction in 45-degree sectors, same landing runway, same size class), defined as
the 20th percentile of their transit times. What's left is holding, vectoring and
slowing down for sequencing. The report goes to `data/time_lost/ICAO.json`, with one
row per landing in `ICAO.csv` (both gitignored). This is my version on public data,
not the official figure.

35 days of history (Oct 17 - Nov 21), about 18-20 thousand landings per airport:

| | Mean lost | Median | 90th pct | Lose over 5 min | Holding-like turns | Total |
| --- | --- | --- | --- | --- | --- | --- |
| Logan | 2.7 min | 1.5 | 6.9 | 18% | 3% | 791 h |
| JFK | 2.1 min | 1.4 | 5.1 | 11% | 1% | 619 h |
| Heathrow | 5.0 min | 3.3 | 12.7 | 40% | 39% | 1,665 h |

Time lost grows with how busy the hour is (landings within 30 minutes either side):

| Landings that hour | 0-9 | 10-19 | 20-29 | 30-39 | 40+ |
| --- | --- | --- | --- | --- | --- |
| Logan | 0.9 | 0.9 | 2.0 | 3.4 | 3.4 |
| JFK | 0.8 | 1.1 | 1.9 | 2.5 | 2.9 |
| Heathrow | 1.4 | 0.7 | 3.0 | 4.3 | 8.0 |

(The 20-day run gave nearly the same picture: Logan 2.7, JFK 2.2, Heathrow 4.5 min.)

Heathrow is the outlier, and that's by design. Over a third of its arrivals fly a
holding pattern, because it keeps a queue in the stacks so the runway never sits
idle. Logan and JFK mostly absorb delay with vectors and speed. Heathrow's number is
also an underestimate: when nearly every arrival queues, the 20th percentile
"unimpeded" time already includes some queueing. "Holding-like" means at least 540
degrees of turning inside the ring.

## First come, first served vs. what happened

`python scheduler.py` (run after `time_lost.py`) replays every recorded arrival through
the simplest possible scheduler. Each plane's earliest possible landing is when it
crossed 40 nm plus its unimpeded time. On the runway it used, planes land in
that order, each as soon as the runway allows.

The runway's pace is measured, not assumed: per runway and aircraft-size pair, it's
the median gap behind a landing when the next plane was already queued. That gap
already includes room for departures on mixed runways and the controllers' normal
margin. My first version used the tightest gaps ever flown and pinned the logged
departures in place. On Logan's mixed runway 04R that starved arrivals into a
100-minute queue, and everywhere else FCFS looked impossibly good.

Logged delays also contain time that isn't sequencing (a longer route, a slower
plane): even in quiet hours arrivals lose 1.0 / 1.1 / 1.6 min at Logan / JFK /
Heathrow, against ~0.1 for the replay. So logged delay is shown minus that quiet-hour
floor. Mean delay per arrival, in minutes, by how busy the hour was:

| Landings that hour | Logan: logged / FCFS | JFK: logged / FCFS | Heathrow: logged / FCFS |
| --- | --- | --- | --- |
| 20-29 | **1.0** / 2.0 | **0.8** / 1.6 | 0.8 / 0.8 |
| 30-39 | **2.3** / 3.8 | **1.4** / 4.4 | 2.9 / **2.1** |
| 40+ | **2.6** / 3.4 | **1.8** / 5.9 | 5.7 / **3.9** |

(35 days, Oct 17 - Nov 21; 43-128 hours with 40+ landings per airport.)

When it's busy, Logan and JFK controllers beat arrival order, JFK by 3-4 minutes per
arrival. Swapping planes and using speed control to fill gaps pays off.

Heathrow is the exception in its busiest hours: its arrivals lose more than a naive
queue would give them. That's the cost of the holding stacks. Heathrow keeps a queue
on purpose so the runway never waits for a plane, which buys throughput with extra
minutes per flight. The replay assumes perfect delivery to the runway, which is
exactly what the stacks are insurance against.

Limits: runways are fixed to the ones actually used, dependent runways (crossing or
close parallels) are treated as independent, and any delay can be absorbed. The
report goes to `data/scheduler/ICAO.json`, with per-hour `ICAO_hours.csv`
(gitignored).

### The optimizer

This is the same replay, but each plane may move up to k places from first-come
order (Constrained Position Shifting, the standard way to keep reordering realistic
for controllers and fair to airlines), minimising total delay. It's solved exactly
for each busy period with a dynamic programme over positions (checked against brute
force on 300 random small cases), and takes seconds for all 35 days.

Mean delay per arrival, minutes (logged minus quiet-hour floor / naive / optimizer
with up to 1, 2, 3 places):

| Landings that hour | Logan | JFK | Heathrow |
| --- | --- | --- | --- |
| 20-29 | **1.0** / 2.0 / 1.9 / 1.8 / 1.7 | **0.8** / 1.6 / 1.3 / 1.2 / 1.2 | 0.8 / 0.8 / 0.8 / 0.8 / 0.8 |
| 30-39 | **2.3** / 3.8 / 3.6 / 3.4 / 3.3 | **1.4** / 4.4 / 3.3 / 2.9 / 2.7 | 2.9 / 2.1 / 1.9 / 1.8 / **1.8** |
| 40+ | **2.6** / 3.4 / 3.0 / 2.9 / 2.8 | **1.8** / 5.9 / 4.4 / 3.9 / 3.8 | 5.7 / 3.9 / 3.6 / 3.4 / **3.3** |

Reordering gives 12-38% less delay than first-come in busy hours (most at JFK, whose
naive queue is the worst), mostly by grouping heavy jets so fewer planes sit behind
their bigger wake gaps. Most of the gain comes from moving planes by one or two
places.

But the controllers at Logan and especially JFK beat even the optimizer. They
have levers the replay doesn't: choosing and rebalancing runways (JFK lands on
several at once), squeezing gaps below their usual size in a rush, and running
dependent runways together. So reordering alone isn't where their skill shows, and
the next step was to let the optimizer pick runways too.

Heathrow is the one place an optimizer shows room: about 2.3 minutes per arrival in
its busiest hours. That's mostly the holding-stack buffer, which Heathrow keeps on
purpose so the runway never waits.

### Letting the optimizer choose runways

Each plane may also move to another runway that, at that moment, was being
used mainly for landings (at least 2 landings within 20 minutes, departures no more
than half of them) and that its size class normally uses. Its earliest landing changes
with the runway's approach path. It's greedy: planes go in order of earliest landing,
each to the runway where it can land first, then the position-shift optimizer runs
per runway. My first try allowed any runway with a couple of landings and "won" by
landing arrivals on departure runways (JFK 31L and Heathrow 09R), so the departure
check matters.

| 40+ landings/h | Logged (minus floor) | Optimizer, own runway | Optimizer + runway choice | Arrivals moved |
| --- | --- | --- | --- | --- |
| Logan | 2.6 | 2.8 | **2.3** | 6.9% |
| JFK | **1.8** | 3.8 | 3.9 | 2.3% |
| Heathrow | 5.7 | 3.3 | **3.3** | 1.6% |

Runway choice explains Logan's busiest hours: with it, the optimizer edges out the
controllers (2.3 vs 2.6 min). But only there: at 30-39 landings an hour, Logan's
controllers still win (2.3 vs 3.1 with runway choice). It doesn't explain JFK at all,
whose arrival runways are already used to the full. What's left is either controller skill
the replay can't model (tighter gaps in a rush, dependent runway operations) or a
weakness of the comparison: the quiet-hour floor (1.1 min at JFK) may not apply to
busy hours if quiet-hour approaches are longer by design. This data can't tell those
apart. All of this held from 20 to 35 days of data.

One caveat on the whole comparison: the quiet-hour floor assumes non-sequencing
delay (routes, slower planes) is the same in busy hours, and the runway pace comes
from medians, so controllers squeezing tighter in a rush looks like skill here.

## The transfer controller: one model for any airport

A controller moved from Boston to JFK brings general skills and only needs to learn
the layout and how the airport is running right now. `python transfer.py` tests
whether a model can do the same. The generic models only get features measured
relative to the airport and its live state (distance, height above the field, speed,
descent, heading vs the airport, position relative to the runway in use, recent
landings, time of day, glide path, closing rate, best-fitting neighbour) and none of
what ties a model to one airport (compass bearing and track, runway names, altitude
above sea level).

Each airport takes a turn as the new airport, tested on its last 10 days. The local
expert (all features) trains on its first k days. The transfer model trains on the
other two airports plus the new airport's first k days (k = 0 is day one on the
job). The report goes to `data/models/TRANSFER_report.json`.

Landing time (typical error, minutes):

| Days of local data | Logan: local / transfer | JFK: local / transfer | Heathrow: local / transfer |
| --- | --- | --- | --- |
| 0 | - / **1.34** | - / **1.48** | - / **1.81** |
| 1 | 1.91 / **1.33** | 2.15 / **1.49** | 3.36 / **1.65** |
| 3 | 1.32 / **1.29** | **1.12** / 1.14 | 1.69 / **1.49** |
| 7 | 1.46 / **1.30** | **1.06** / 1.09 | 1.54 / **1.40** |
| 10 | 1.16 / - | 1.01 / - | 1.46 / - |

Is it landing here? (predictions right / arrivals found, local vs transfer):

| Days of local data | Logan | JFK | Heathrow |
| --- | --- | --- | --- |
| 0 | - vs 98% / 78% | - vs 66% / 73% | - vs 84% / 83% |
| 1 | 94% / 94% vs 98% / 80% | 91% / 97% vs 71% / 82% | 97% / 92% vs 90% / 91% |
| 3 | 96% / 95% vs 98% / 88% | **97% / 99%** vs 89% / 96% | 98% / 99% vs 92% / 96% |
| 7 | 97% / 98% vs 97% / 92% | 97% / 99% vs 94% / 97% | 98% / 100% vs 95% / 99% |

(Old hand-written rule on the same test days: 74% / 75%, 46% / 69%, 66% / 76%. With
35 days of history, the 10 test days and up to 7 training days per airport are all
recorded days; the 20-day run gave the same picture.)

The two tasks go opposite ways.

Landing time transfers. From day one the generic model is about as good as a local
expert, and with one day of local data it beats every local expert by a wide margin.
The local experts memorize the few days they saw (Heathrow's 1-day expert is off by
3.4 min), while the other airports' data keeps the generic one steady. It's mostly
physics. Only JFK's local expert catches up, after about 3 days (1.12 vs 1.14 min).

"Is it landing here?" doesn't transfer. On day one at JFK a third of the generic
model's predictions go to planes landing elsewhere, and even with the other airports'
data it stays below a local model trained on just 3 days. Who is coming to you
depends on the neighbourhood (where Newark, LaGuardia and Teterboro are and which way
their traffic flows), which is exactly the local knowledge I stripped out to make the
model generic. New York, with five busy airports close together, is the hardest case.

So a controller from Boston could time landings at JFK on day one but would need
about three days of watching to learn which planes belong to Newark, and the same
goes for the models. Next I want to try a "settling-in" hybrid that starts generic
and switches to local features once a few days of local data exist.

## Roadmap

1. Repo hygiene
2. React + TypeScript frontend: aircraft list, detail panel
3. "Ask Flive": chat over the live state using a local LLM with tool calling
4. Arrival/departure detection per flight (runway, touchdown/liftoff time), done offline in `events.py`
5. Landing-time model: predicted landing times and order vs. actual. The model, live predictions, scoring of live predictions and the "is it landing here?" classifier are done
6. Time lost on arrival (`time_lost.py`), then a first come, first served replay, position-shift optimizer and runway choice (`scheduler.py`). Both done
7. A generic "transfer controller" model, tested in `transfer.py`: landing time transfers from day one, "is it landing here?" needs ~3 days of local data. The settling-in hybrid is next
8. Always-on deployment, done (Oracle VM + Vercel, see Deploying)

## Data

Live positions: [adsb.fi](https://adsb.fi) open data, a community network of
volunteer ADS-B receivers. Map: [OpenFreeMap](https://openfreemap.org),
© [OpenMapTiles](https://www.openmaptiles.org/),
© [OpenStreetMap](https://www.openstreetmap.org/copyright) contributors.
Aircraft types: [tar1090-db](https://github.com/wiedehopf/tar1090-db) (Mictronics).
Airlines: [OpenFlights](https://openflights.org/data) (ODbL). Historical traces:
[adsb.lol](https://adsb.lol) globe_history (ODbL). Photos:
[Planespotters.net](https://www.planespotters.net) (credited per photo). Logos:
[Jxck-S/airline-logos](https://github.com/Jxck-S/airline-logos); trademarks belong
to their airlines.
