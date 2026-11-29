"""Draws docs/architecture.svg, the system diagram in the README.

    python scripts/draw_architecture.py

Every box is placed by hand (explicit coordinates), so after moving or adding a
part, re-run this and look at the SVG.
"""
import sys
from pathlib import Path
from html import escape

W, H = 1440, 992
# Plain on purpose: white boxes, thin dark lines, grey for things I don't run,
# one blue for the live path (provider -> server -> browser).
INK, LINE, BLUE = "#3d4650", "#9aa3ad", "#1f5fae"
K = {  # fill, stroke
    "ext":   ("#eef0f2", LINE),
    "srv":   ("#ffffff", INK),
    "ml":    ("#ffffff", INK),
    "web":   ("#ffffff", INK),
    "store": ("#ffffff", INK),
    "off":   ("#ffffff", LINE),
}
TXT, SUB = "#17202a", "#4f5a66"
MONO = "IBM Plex Mono, Consolas, Menlo, monospace"
FILE_EXT = (".py", ".ts", ".tsx", ".sh", ".json", ".html")
out = []


def t(x, y, s, size=12, color=TXT, weight=400, anchor="start", mono=False, spacing=0):
    ff = f' font-family="{MONO}"' if mono else ""
    ls = f' letter-spacing="{spacing}"' if spacing else ""
    out.append(f'<text x="{x}" y="{y}" font-size="{size}" fill="{color}" font-weight="{weight}" '
               f'text-anchor="{anchor}"{ff}{ls}>{escape(s)}</text>')


def is_file(title):
    return any(part.strip().endswith(FILE_EXT) for part in title.split(","))


def box(x, y, w, h, kind, title, lines=(), dashed=False, center=False, accent=False):
    f, s = K[kind]
    if accent:
        s = BLUE
    d = ' stroke-dasharray="5 4"' if dashed else ""
    out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" rx="1" fill="{f}" stroke="{s}" stroke-width="1"{d}/>')
    cx = x + w / 2
    tx, anc = (cx, "middle") if center else (x + 10, "start")
    mono = is_file(title)
    t(tx, y + 19, title, 12 if mono else 12.5, TXT, 500 if mono else 600, anc, mono=mono)
    for i, ln in enumerate(lines):
        t(tx, y + 36 + i * 15, ln, 11.5, SUB, 400, anc)


def cyl(x, y, w, h, title, lines=()):
    f, s = K["store"]
    ry = 7
    out.append(f'<path d="M{x},{y+ry} a{w/2},{ry} 0 0,0 {w},0 v{h-2*ry} a{w/2},{ry} 0 0,1 {-w},0 z" '
               f'fill="{f}" stroke="{s}" stroke-width="1"/>')
    out.append(f'<ellipse cx="{x+w/2}" cy="{y+ry}" rx="{w/2}" ry="{ry}" fill="{f}" stroke="{s}" stroke-width="1"/>')
    t(x + w / 2, y + ry + 21, title, 12.5, TXT, 600, "middle")
    for i, ln in enumerate(lines):
        t(x + w / 2, y + ry + 37 + i * 15, ln, 11.5, SUB, 400, "middle")


def section(x, y, w, h, title, note=""):
    out.append(f'<rect x="{x}" y="{y}" width="{w}" height="{h}" fill="none" stroke="#c3cad2" stroke-width="1"/>')
    t(x + 14, y + 22, title.upper(), 11.5, INK, 600, spacing=1.2)
    if note:
        t(x + w - 14, y + 22, note, 11.5, SUB, 400, "end")


def arrow(pts, label=None, at=None, dashed=False, live=False):
    d = "M" + " L".join(f"{px},{py}" for px, py in pts)
    da = ' stroke-dasharray="5 4"' if dashed else ""
    color, mk, sw = (BLUE, "ahb", 1.6) if live else (INK, "ah", 1)
    out.append(f'<path d="{d}" fill="none" stroke="{color}" stroke-width="{sw}"{da} marker-end="url(#{mk})"/>')
    if label:
        lx, ly = at or ((pts[0][0] + pts[-1][0]) / 2, (pts[0][1] + pts[-1][1]) / 2)
        wdt = len(label) * 6.0 + 10
        out.append(f'<rect x="{lx - wdt/2}" y="{ly - 9}" width="{wdt}" height="16" fill="#ffffff"/>')
        t(lx, ly + 3, label, 10.5, SUB, 400, "middle")


# ---------------------------------------------------------------- frame
out.append(f'<rect x="0" y="0" width="{W}" height="{H}" fill="#ffffff"/>')
t(20, 40, "Flive architecture", 15, TXT, 600)

# ---------------------------------------------------------------- column A: outside data
section(20, 72, 250, 618, "Outside data")
A = [("adsb.fi", ["Logan 5 s, JFK and LHR 10 s,", "followed plane every 2 s"]),
     ("OpenSky Network", ["whole world every 90 s", "(OAuth2 client login)"]),
     ("aviationweather.gov", ["every METAR, every 10 min"]),
     ("Planespotters API", ["aircraft photos by hex code"]),
     ("airline-logos (GitHub)", ["airline logo images"]),
     ("Ollama", ["LLM for Ask Flive (off)"])]
AY = [108, 186, 264, 342, 420, 498]
for (ti, ln), y in zip(A, AY):
    box(36, y, 218, 64, "ext", ti, ln, dashed=ti == "Ollama")

# ---------------------------------------------------------------- column B: server
section(290, 72, 640, 618, "Server, Oracle VM in Docker", "129-80-140-192.sslip.io")
P = [("adsb_feed.py", ["area pollers, at most one", "request a second"]),
     ("world_feed.py", ["drops duplicates, 5-degree", "grid so views are quick"]),
     ("weather.py", ["pressure field, fixes low", "altitudes"]),
     ("photos.py", ["photo lookup, cached", "(links only, no images)"]),
     ("logos.py", ["logo cache on disk"]),
     ("ask.py", ["Ask Flive tools (off)"])]
for (ti, ln), y in zip(P, AY):
    box(306, y, 210, 64, "srv", ti, ln, dashed=ti == "ask.py", accent=ti == "adsb_feed.py")
    arrow([(254, y + 32), (304, y + 32)], live=ti == "adsb_feed.py")
    arrow([(516, y + 32), (541, y + 32)], live=ti == "adsb_feed.py")

# core
cx0, cy0, cw, ch = 543, 108, 194, 454
f, s = K["srv"]
out.append(f'<rect x="{cx0}" y="{cy0}" width="{cw}" height="{ch}" rx="1" fill="{f}" stroke="{BLUE}" stroke-width="1.6"/>')
t(cx0 + 12, cy0 + 22, "server.py", 13, TXT, 600, mono=True)
t(cx0 + 92, cy0 + 22, "FastAPI", 11.5, SUB)
core = ["one process, async tasks", "keeps the newest snapshots", "sends each viewer the world", "planes in their view (max 2000)",
        "one poll feeds every", "browser"]
for i, ln in enumerate(core):
    t(cx0 + 12, cy0 + 42 + i * 15, ln, 11.5, SUB)
out.append(f'<line x1="{cx0+12}" y1="{cy0+142}" x2="{cx0+cw-12}" y2="{cy0+142}" stroke="#c3cad2"/>')
t(cx0 + 12, cy0 + 162, "endpoints", 11.5, INK, 600)
eps = ["WS  /ws  live feed", "GET /api/aircraft/{hex}", "GET /api/logo/{code}", "GET /api/airports",
       "GET /api/world", "GET /api/eta/status", "POST /api/ask  (off)"]
for i, ln in enumerate(eps):
    out.append(f'<text x="{cx0+12}" y="{cy0+182+i*17}" font-size="11.5" fill="{SUB}" '
               f'font-family="{MONO}">{escape(ln)}</text>')

# right inner column
RX, RW = 760, 154
box(RX, 108, RW, 124, "srv", "Caddy", ["HTTPS, Let's Encrypt", "proxies to the app", "on port 7860"], accent=True)
arrow([(cx0 + cw, 170), (RX - 2, 170)], live=True)
box(RX, 250, RW, 80, "ml", "eta.py", ["one per airport: landing", "time, runway, and is it", "landing here at all"])
box(RX, 346, RW, 64, "ml", "global_model.py", ["rough ETA for any", "airport"])
box(RX, 426, RW, 64, "srv", "aircraft_db.py", ["type, registration,", "operator"])
for y in (290, 378, 458):
    arrow([(cx0 + cw, y), (RX - 2, y)])

# stores
cyl(306, 586, 210, 76, "snapshot logs", ["every 15 s, a file per airport", "per day, kept 7 days"])
cyl(cx0, 586, cw, 76, "models", ["data/models/*.joblib"])
cyl(RX, 586, RW, 76, "reference data", ["aircraft.sqlite, airports,", "runways, airlines"])
arrow([(570, cy0 + ch), (570, 574), (411, 574), (411, 584)], "writes", at=(490, 574))
arrow([(700, 586), (700, cy0 + ch + 2)], "loaded at start", at=(686, 574))
arrow([(RX + RW / 2, 586), (RX + RW / 2, 492)], "lookups", at=(RX + RW / 2, 540))

# ---------------------------------------------------------------- column C: website
section(950, 72, 470, 618, "Website, static on Vercel", "flivemap.vercel.app")
box(970, 108, 210, 54, "web", "Vercel", ["React + TS build, forwards /api/*"])
box(1206, 108, 198, 54, "ext", "OpenFreeMap", ["vector map tiles"])
arrow([(970, 135), (RX + RW + 2, 135)], "/api/*", at=(942, 124))

grp_y0, grp_y1 = 180, 404
out.append(f'<rect x="962" y="{grp_y0}" width="450" height="{grp_y1-grp_y0}" fill="none" stroke="{LINE}" stroke-dasharray="4 3"/>')
t(974, grp_y0 + 17, "map page", 11.5, INK, 600)
t(1034, grp_y0 + 17, "index.html, App.tsx", 11, SUB, mono=True)
box(970, 206, 210, 80, "web", "useLiveFeed.ts", ["WebSocket, reconnects,", "shows connection progress"], accent=True)
box(1206, 206, 198, 80, "web", "MapView.tsx", ["MapLibre (WebGL), planes", "glide between updates"], accent=True)
box(970, 306, 210, 86, "web", "status.ts, airports.ts", ["status labels, search,", "stats from each snapshot"])
box(1206, 306, 198, 86, "web", "panels", ["TopBar, StatsCard,", "FlightTable, DetailPanel,", "ChatPanel (off)"])
arrow([(RX + RW, 205), (944, 205), (944, 246), (968, 246)], "wss", at=(931, 194), live=True)
arrow([(1075, 286), (1075, 304)])
arrow([(1180, 349), (1204, 349)])
arrow([(1180, 246), (1204, 246)], live=True)
arrow([(1305, 162), (1305, 204)], "tiles", at=(1330, 172))

box(970, 430, 210, 64, "web", "About.tsx", ["how it works, FAQ,", "glossary"])
box(1206, 430, 198, 64, "web", "Results.tsx", ["charts and tables from", "results.json"])
out.append(f'<rect x="1105" y="560" width="180" height="34" fill="#ffffff" stroke="{INK}" stroke-width="1"/>')
t(1195, 582, "someone's browser", 12.5, TXT, 500, "middle")
arrow([(1150, 560), (1075, 496)])
arrow([(1240, 560), (1305, 496)])
arrow([(1195, 560), (1195, 406)], "opens", at=(1195, 520))

# ---------------------------------------------------------------- offline pipeline
section(20, 712, 1400, 262, "Offline pipeline", "scripts/overnight.sh runs the lot")
oy1, oy2 = 760, 880
box(36, oy1, 190, 72, "ext", "adsb.lol archive", ["daily worldwide history,", "35 days pulled so far"])
box(36, oy2, 190, 72, "ext", "OpenSky arrivals", ["arrival records per", "airport"])
box(250, oy1, 175, 72, "ml", "import_history.py", ["keeps traces near", "each airport"])
box(450, oy1, 190, 72, "ml", "events.py", ["finds landings, takeoffs", "and their runways"])
box(450, oy2, 190, 72, "ml", "validate_events.py", ["finds 95-97% of landings,", "99-100% of finds are right"])
box(665, oy1, 160, 72, "ml", "dataset.py", ["training rows,", "one per plane per 15 s"])
box(850, oy1, 236, 72, "ml", "training", ["train_eta.py, train_runway.py,", "arrival_model.py, global_model.py"])
box(665, oy2, 421, 72, "ml", "studies", ["score_predictions.py (live accuracy), time_lost.py,",
                                         "scheduler.py (vs. controllers), transfer.py"])
box(1112, oy2, 168, 72, "ml", "export_results.py", ["writes results.json"])
box(1112, oy1, 292, 72, "off", "deploying", ["ship_vm.sh: code + models to the VM", "git push: Vercel rebuilds the site", "(the server loads new models on restart)"])

arrow([(226, oy1 + 36), (248, oy1 + 36)])
arrow([(425, oy1 + 36), (448, oy1 + 36)])
arrow([(226, oy2 + 36), (448, oy2 + 36)])
arrow([(545, oy1 + 72), (545, oy2 - 2)], "checked", at=(545, 856))
arrow([(640, oy1 + 36), (663, oy1 + 36)])
arrow([(825, oy1 + 36), (848, oy1 + 36)])
arrow([(640, oy1 + 60), (652, oy1 + 60), (652, oy2 + 36), (663, oy2 + 36)])
arrow([(1086, oy2 + 36), (1110, oy2 + 36)])
# logs -> events, models <- training, results.json -> Results page
arrow([(411, 662), (411, 744), (520, 744), (520, oy1 - 2)], "snapshot logs", at=(466, 744))
arrow([(900, oy1), (900, 700), (640, 700), (640, 664)], "new models", at=(780, 700))
arrow([(1280, oy2 + 36), (1412, oy2 + 36), (1412, 462), (1406, 462)], "results.json", at=(1350, 916))

svg = (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
       f'font-family="IBM Plex Sans, Segoe UI, -apple-system, Helvetica, Arial, sans-serif">'
       '<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" '
       'orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#3d4650"/></marker>'
       '<marker id="ahb" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" '
       'orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#1f5fae"/></marker></defs>'
       + "\n".join(out) + "</svg>\n")
dest = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent / "docs" / "architecture.svg"
dest.write_text(svg, encoding="utf-8")
print("written", dest)
