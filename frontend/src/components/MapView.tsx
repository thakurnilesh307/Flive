import { useEffect, useRef } from "react";
import {
  Map as GLMap, Marker, Popup, setWorkerUrl,
  type ExpressionSpecification, type GeoJSONSource, type MapLayerMouseEvent, type SymbolLayerSpecification,
} from "maplibre-gl";
import type { Feature, FeatureCollection, Geometry, Point } from "geojson";
import "maplibre-gl/dist/maplibre-gl.css";
import maplibreWorkerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?url";
import type { Derived } from "../status";
import type { BBox, LatLon } from "../types";
import { KBOS, MS_TO_KT, project } from "../geo";
import { flightLabel } from "../format";
import { PLANE_PATH } from "./icons";
import { add3D, restyleBasemap } from "../basemap";
import { meshKind } from "../aircraft3d";
import type { Colors3D, Plane3D, Planes3D } from "../planes3d";

// After bundling, MapLibre can't find its worker next to our JS; tell it where Vite put it.
setWorkerUrl(maplibreWorkerUrl);

interface Props {
  /** Boston aircraft (5 s feed), with derived status */
  aircraft: Derived[];
  /** worldwide aircraft in view (slower feed), already minus the Boston ones */
  world: Derived[];
  selectedId: string | null;
  /** ids hidden by the search filter (dimmed on the map), or null for none */
  dimmed: Set<string> | null;
  trail: LatLon[];
  clockSkew: number;
  onSelect: (id: string | null) => void;
  onMapReady: (map: GLMap) => void;
  /** called (debounced) with the visible bounds whenever the view changes */
  onViewChange?: (bbox: BBox, center: LatLon, zoom: number) => void;
  /** keep the camera centred on the selected plane */
  follow: boolean;
  onFollowChange: (follow: boolean) => void;
  theme: "dark" | "light";
}

const STALE_S = 30;              // fade aircraft we haven't heard from in this long
const MAX_EXTRAPOLATE_S = 20;    // Boston: never dead-reckon further than this
const GROUND_EXTRAPOLATE_S = 4;  // taxiing planes turn often: glide only briefly past the last fix
const GROUND_MOVING_MS = 1.5;    // ~3 kt: slower than this on the ground = parked, don't move it
const WORLD_EXTRAPOLATE_S = 120; // world updates are ~90 s apart; cap the glide a bit beyond that
const LOCAL_FRAME_MS = 33;  // Boston planes redraw ~30 times a second (few planes, cheap)
const WORLD_FRAME_MS = 250; // world planes redraw 4 times a second (up to 2,000 planes)
const LOCAL_BLEND_MS = 1200; // when a real position arrives, slide to it over this long instead of snapping
const WORLD_BLEND_MS = 2500;
const MAX_BLEND_DEG = 0.3;
const FOLLOW_ZOOM = 11;       // clicking a plane zooms in at least this far
const FLY_IN_MS = 900;        // how long the zoom-in to a clicked plane takes
const VIEW_REPORT_MAX_MS = 1500; // while following, the map moves every frame: still report the view this often   // corrections bigger than this (~18 nm) are real jumps: snap
const STYLES = {
  dark: "https://tiles.openfreemap.org/styles/dark",       // recoloured slate grey in basemap.ts
  light: "https://tiles.openfreemap.org/styles/positron",
};
// Aircraft and trail colours per theme (planes are one white SDF image, recoloured here).
const PLANE_COLORS = {
  dark: { sel: "#4c9be8", ground: "#717a85", air: "#e3e7ec", haloSel: "rgba(15,19,24,0.95)", halo: "rgba(15,19,24,0.85)", trail: "#4c9be8" },
  light: { sel: "#1f5fae", ground: "#8a929c", air: "#17202a", haloSel: "rgba(248,249,251,0.95)", halo: "rgba(248,249,251,0.9)", trail: "#1f5fae" },
};
type FC = FeatureCollection<Geometry>;
// Everything you can click or hover: flat icons and the 3D shapes.
const PLANE_LAYERS = ["world-planes", "local-planes", "world3d-planes", "local3d-planes"];

function estimate(d: Derived, serverNow: number, cap: number): LatLon | null {
  const a = d.a;
  if (a.lat == null || a.lon == null) return null;
  if (a.velocity_ms == null || a.track_deg == null || a.time_position == null
    || (a.on_ground && a.velocity_ms < GROUND_MOVING_MS)) {
    return [a.lat, a.lon];
  }
  // Taxiing planes glide too, but only a few seconds: the next fix (every ~2 s for a
  // followed plane) arrives before a turn takes it far off the projected line.
  const dt = Math.min(a.on_ground ? Math.min(cap, GROUND_EXTRAPOLATE_S) : cap, Math.max(0, serverNow - a.time_position));
  return project([a.lat, a.lon], a.track_deg, a.velocity_ms * MS_TO_KT, dt);
}

/** Plane silhouette as a white SDF image, so layers can recolor it (icon-color). */
function planeImage(size = 64): ImageData {
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d")!;
  ctx.scale(size / 24, size / 24);
  ctx.fillStyle = "#fff";
  ctx.fill(new Path2D(PLANE_PATH));
  return ctx.getImageData(0, 0, size, size);
}

const empty = (): FC => ({ type: "FeatureCollection", features: [] });

// ---- 3D planes (only while the map is tilted) ---------------------------------------
// MapLibre symbols can't leave the ground, so in 3D each airborne plane is also drawn
// as a flat plane-shaped polygon extruded at its altitude (fill-extrusion: native, GPU,
// clickable, themeable), with a thin stem down to its flat icon, which stays on the
// ground as a grey "shadow". No extra library.
const TILT_3D_DEG = 3;       // pitch above this = 3D mode
const PLANE_3D_PX = 28;      // drawn length on screen (at the centre of the view), like the icons
// Plane outline, nose = +y, units of half the length; mirrored for the left side.
const HALF: [number, number][] = [
  [0, 1], [0.09, 0.82], [0.09, 0.3], [0.95, -0.12], [0.95, -0.28], [0.09, -0.08],
  [0.09, -0.62], [0.36, -0.82], [0.36, -0.95], [0, -0.88],
];
const OUTLINE: [number, number][] = [...HALF, ...HALF.slice(1, -1).reverse().map(([x, y]) => [-x, y] as [number, number])];

/** Altitude to draw at, metres: geometric if known, else pressure-corrected, else raw;
 *  carried forward with the climb/descent rate like the position. */
function altitude(d: Derived, serverNow: number, cap: number): number {
  const a = d.a;
  if (a.on_ground) return 0;
  let alt = a.geo_alt_m ?? a.alt_qnh_m ?? a.baro_alt_m ?? 0;
  if (a.vert_rate_ms != null && a.time_position != null) {
    alt += a.vert_rate_ms * Math.min(cap, Math.max(0, serverNow - a.time_position));
  }
  return Math.max(0, alt);
}

/** Plane polygon around [lon, lat], `len` metres long, pointing along `track`. */
function planeShape(lon: number, lat: number, track: number, len: number, scale = 1): number[][] {
  const th = (track * Math.PI) / 180, c = Math.cos(th), s = Math.sin(th);
  const mLat = 111320, mLon = 111320 * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  const h = (len / 2) * scale;
  const ring = OUTLINE.map(([x, y]) => {
    const e = (x * c + y * s) * h, n = (-x * s + y * c) * h;   // rotate clockwise by track
    return [lon + e / mLon, lat + n / mLat];
  });
  return [...ring, ring[0]];
}

/** Small square column from the ground up to the plane. */
function stemShape(lon: number, lat: number, size: number): number[][] {
  const mLat = 111320, mLon = 111320 * Math.max(0.05, Math.cos((lat * Math.PI) / 180));
  const dx = size / 2 / mLon, dy = size / 2 / mLat;
  return [[lon - dx, lat - dy], [lon + dx, lat - dy], [lon + dx, lat + dy], [lon - dx, lat + dy], [lon - dx, lat - dy]];
}

/** Extruded shapes for the airborne planes among `points` (the same features the
 *  flat layers draw, so positions match exactly). */
/** Drawn length of a jet in metres: ~28 px at the centre of the view, shrinking when
 *  zoomed out like the flat icons (icon-size 0.32 -> 0.72 from zoom 1 to 13). */
function drawLength(zoom: number, centerLat: number, floorM = 60) {
  const mPerPx = (40075016 * Math.cos((centerLat * Math.PI) / 180)) / (512 * 2 ** zoom);
  const k = Math.min(1, Math.max(0.45, 0.45 + (0.55 * (zoom - 1)) / 12));
  return Math.max(floorM, PLANE_3D_PX * k * mPerPx);
}

/** Highest zoom at which a tilted camera still looks DOWN on a plane at `altM`:
 *  MapLibre's camera sits ~1.5 viewport heights (in pixels) from the centre, so its
 *  height above ground is that distance x cos(pitch). Keep it 30% above the plane. */
function maxFollowZoom(altM: number, pitchDeg: number, viewH: number, centerLat: number) {
  const camPx = 1.5 * viewH * Math.cos((pitchDeg * Math.PI) / 180);
  const mPerPxNeeded = (1.3 * altM) / Math.max(camPx, 1);
  return Math.log2((40075016 * Math.cos((centerLat * Math.PI) / 180)) / (512 * mPerPxNeeded));
}

/** Stems (always) and flat extruded plane shapes (only until the deck.gl models have
 *  loaded, or if they can't) for the airborne planes among `points`. */
function shapes3D(points: Feature<Point>[], zoom: number, centerLat: number, withPlanes: boolean): FC {
  const len = drawLength(zoom, centerLat);
  const out: Feature<Geometry>[] = [];
  for (const f of points) {
    const p = f.properties!;
    if (p.ground) continue;
    const [lon, lat] = f.geometry.coordinates;
    const alt = p.alt as number;
    const thick = withPlanes ? len * 0.1 : 0;
    const common = { id: p.id, label: p.label, sel: p.sel, dim: p.dim, stale: p.stale };
    out.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [stemShape(lon, lat, len * 0.025)] },
      properties: { ...common, kind: "stem", base: 0, top: Math.max(0, alt - thick / 2) } });
    if (withPlanes) out.push({ type: "Feature", geometry: { type: "Polygon", coordinates: [planeShape(lon, lat, p.rot as number, len, p.sel ? 1.3 : 1)] },
      properties: { ...common, kind: "plane", base: alt, top: alt + thick } });
  }
  return { type: "FeatureCollection", features: out };
}

/**
 * Hides the snap when a fresh position arrives. Dead reckoning puts a plane slightly
 * off from where the next real report says it is; instead of jumping there, we
 * remember the gap and shrink it to zero over `blendMs`.
 */
function makeSmoother(blendMs: number) {
  const shown = new Map<string, LatLon>();   // where each plane was last drawn
  const seenTp = new Map<string, number>();  // last time_position we saw per plane
  const gap = new Map<string, { dLat: number; dLon: number; t0: number }>();
  const ease = (t: number) => t * t * (3 - 2 * t); // smoothstep

  function place(id: string, tp: number | null | undefined, est: LatLon, now: number): LatLon {
    const prevTp = seenTp.get(id);
    const prev = shown.get(id);
    if (tp != null) seenTp.set(id, tp);
    if (prev && tp != null && prevTp != null && tp !== prevTp) {
      let dLon = prev[1] - est[1];
      if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
      const dLat = prev[0] - est[0];
      if (Math.abs(dLat) < MAX_BLEND_DEG && Math.abs(dLon) < MAX_BLEND_DEG) gap.set(id, { dLat, dLon, t0: now });
      else gap.delete(id);
    }
    let pos = est;
    const g = gap.get(id);
    if (g) {
      const t = (now - g.t0) / blendMs;
      if (t >= 1) gap.delete(id);
      else {
        const k = 1 - ease(t);
        pos = [est[0] + g.dLat * k, est[1] + g.dLon * k];
      }
    }
    shown.set(id, pos);
    return pos;
  }

  /** Forget planes that left the feed so the maps don't grow forever. */
  function prune(alive: Set<string>) {
    if (shown.size <= alive.size + 100) return;
    for (const m of [shown, seenTp, gap]) for (const id of m.keys()) if (!alive.has(id)) m.delete(id);
  }

  return { place, prune };
}

/**
 * Visible lat/lon box from the map's own pixel size: unproject a ring of points
 * along the edges. More reliable than getBounds() with globe projection, and
 * edge points that fall off the globe (space) are skipped.
 */
function visibleBox(map: GLMap): BBox {
  if (map.getZoom() < 2.5) return [-180, -85, 180, 85];      // globe view: whole world
  const c = map.getCanvas();
  const w = c.clientWidth, h = c.clientHeight;
  const lons: number[] = [], lats: number[] = [];
  const steps = 8;
  for (let i = 0; i <= steps; i++) {
    for (const [x, y] of [[(w * i) / steps, 0], [(w * i) / steps, h], [0, (h * i) / steps], [w, (h * i) / steps]]) {
      const p = map.unproject([x, y]);
      if (Number.isFinite(p.lng) && Number.isFinite(p.lat)) { lons.push(p.lng); lats.push(p.lat); }
    }
  }
  if (!lons.length) return [-180, -85, 180, 85];
  // Unwrap longitudes around the center so a view crossing ±180 stays one span.
  const center = map.getCenter().lng;
  const un = lons.map((lo) => center + ((((lo - center) % 360) + 540) % 360) - 180);
  return [Math.min(...un), Math.max(-90, Math.min(...lats)), Math.max(...un), Math.min(90, Math.max(...lats))];
}

/**
 * Camera padding so a followed plane sits in the middle of the part of the map you
 * can actually see, not behind the detail panel (right) or flight list (bottom).
 */
function freePadding(map: GLMap) {
  const box = map.getCanvasContainer().getBoundingClientRect();
  const pad = { top: 0, right: 0, bottom: 0, left: 0 };
  for (const el of document.querySelectorAll<HTMLElement>(".detail, .table-panel")) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) continue;
    if (r.left > box.left + box.width * 0.5) pad.right = Math.max(pad.right, box.right - r.left);
    else if (r.top > box.top + box.height * 0.3) pad.bottom = Math.max(pad.bottom, box.bottom - r.top);
  }
  // Never squeeze the usable area below ~200 px.
  pad.right = Math.min(pad.right, Math.max(0, box.width - 200));
  pad.bottom = Math.min(pad.bottom, Math.max(0, box.height - 200));
  return pad;
}

const easeInOut = (t: number) => (t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2);

export default function MapView(props: Props) {
  const divRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<GLMap | null>(null);
  const ready = useRef(false);
  const redraw = useRef<(() => void) | null>(null);
  const startFollow = useRef<(() => void) | null>(null);

  // Latest props for timers and MapLibre callbacks.
  const live = useRef(props);
  live.current = props;

  useEffect(() => {
    const map = new GLMap({
      container: divRef.current!,
      style: STYLES[live.current.theme],
      center: [KBOS[1], KBOS[0]],
      zoom: 10,
      minZoom: 1.2,
      maxZoom: 15,
      attributionControl: false, // credits are rendered by App, below the flight list
      // 3D: right-drag (or ctrl-drag, or two fingers) tilts and rotates.
      maxPitch: 70,
    });
    mapRef.current = map;

    // KBOS marker: static markup only (no provider data in HTML strings).
    const kbos = document.createElement("div");
    kbos.className = "kbos-marker";
    kbos.innerHTML = `<div class="kbos-dot"></div><div class="kbos-label">KBOS</div>`;
    new Marker({ element: kbos, anchor: "center" }).setLngLat([KBOS[1], KBOS[0]]).addTo(map);

    const tip = new Popup({ closeButton: false, closeOnClick: false, offset: 14, className: "ac-tip" });

    // Runs on the first load AND after every theme switch (setStyle wipes our image,
    // sources and layers, so they're added back here; the event handlers below stay).
    let wired = false;
    map.on("style.load", () => {
      const theme = live.current.theme;
      const c = PLANE_COLORS[theme];
      restyleBasemap(map, theme);
      add3D(map, theme);
      map.setProjection({ type: "globe" });   // globe when zoomed out, flat map when zoomed in
      if (!map.hasImage("plane")) map.addImage("plane", planeImage(), { sdf: true, pixelRatio: 2 });

      for (const id of ["trail", "world", "local", "world3d", "local3d"]) {
        if (!map.getSource(id)) map.addSource(id, { type: "geojson", data: empty() });
      }

      map.addLayer({
        id: "trail", type: "line", source: "trail",
        paint: { "line-color": c.trail, "line-width": 2.5, "line-dasharray": [1.5, 2.5], "line-opacity": 0.9 },
      });

      // Shared look for both aircraft layers; data-driven by feature properties.
      const scale: ExpressionSpecification =
        ["*", ["case", ["get", "ground"], 0.62, 1], ["case", ["get", "sel"], 1.3, 1]];
      const planeLayout: SymbolLayerSpecification["layout"] = {
        "icon-image": "plane",
        "icon-rotate": ["get", "rot"],
        "icon-rotation-alignment": "map",
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        // "zoom" must be the top-level input, so the per-plane scale goes inside each stop.
        "icon-size": ["interpolate", ["linear"], ["zoom"],
          1, ["*", 0.32, scale], 5, ["*", 0.45, scale], 9, ["*", 0.62, scale], 13, ["*", 0.72, scale]],
        "symbol-sort-key": ["case", ["get", "sel"], 2, ["get", "ground"], 0, 1],
      };
      const planePaint: SymbolLayerSpecification["paint"] = {
        // "shadow": in 3D an airborne plane is drawn up at its altitude; its flat icon
        // stays on the ground under it, grey and faint.
        "icon-color": ["case", ["get", "shadow"], c.ground, ["get", "sel"], c.sel, ["get", "ground"], c.ground, c.air],
        "icon-halo-color": ["case", ["get", "sel"], c.haloSel, c.halo],
        "icon-halo-width": ["case", ["get", "shadow"], 0, ["get", "sel"], 3, ["get", "ground"], 0, 1.2],
        "icon-halo-blur": 0,
        "icon-opacity": ["case", ["get", "dim"], 0.18, ["get", "stale"], 0.4, ["get", "shadow"], 0.35, 1],
      };
      map.addLayer({ id: "world-planes", type: "symbol", source: "world", layout: planeLayout, paint: planePaint });
      map.addLayer({ id: "local-planes", type: "symbol", source: "local", layout: planeLayout, paint: planePaint });
      // 3D planes and stems (empty sources unless the map is tilted).
      for (const src of ["world3d", "local3d"]) {
        map.addLayer({
          id: `${src}-planes`, type: "fill-extrusion", source: src,
          paint: {
            "fill-extrusion-color": ["case",
              ["get", "sel"], c.sel,
              ["any", ["get", "dim"], ["get", "stale"]], c.ground,
              ["==", ["get", "kind"], "stem"], c.ground,
              c.air],
            "fill-extrusion-base": ["get", "base"],
            "fill-extrusion-height": ["get", "top"],
            "fill-extrusion-opacity": 0.95,
            "fill-extrusion-vertical-gradient": false,
          },
        });
      }

      ready.current = true;
      tickLocal();
      tickWorld();
      if (wired) return;   // theme switch: handlers are still attached
      wired = true;

      for (const layer of PLANE_LAYERS) {
        map.on("click", layer, (e: MapLayerMouseEvent) => {
          const id = e.features?.[0]?.properties?.id;
          if (typeof id === "string") live.current.onSelect(id);
        });
        map.on("mouseenter", layer, () => { map.getCanvas().style.cursor = "pointer"; });
        map.on("mousemove", layer, (e: MapLayerMouseEvent) => {
          const f = e.features?.[0];
          if (!f) return;
          // setText, never setHTML: callsigns are untrusted.
          tip.setLngLat(f.geometry.type === "Point" ? f.geometry.coordinates as [number, number] : e.lngLat)
            .setText(String(f.properties?.label ?? "")).addTo(map);
        });
        map.on("mouseleave", layer, () => { map.getCanvas().style.cursor = ""; tip.remove(); });
      }
      map.on("click", (e: MapLayerMouseEvent) => {
        const hit = map.queryRenderedFeatures(e.point, { layers: PLANE_LAYERS });
        if (!hit.length && !models3D?.hit(e.point.x, e.point.y)) live.current.onSelect(null);
      });

      live.current.onMapReady(map);
      reportView();
    });

    // Build features with dead-reckoned positions.
    const localSmooth = makeSmoother(LOCAL_BLEND_MS);
    const worldSmooth = makeSmoother(WORLD_BLEND_MS);
    const features = (list: Derived[], serverNow: number, cap: number, sm: ReturnType<typeof makeSmoother>,
                      opts: { skip?: string | null; prune?: boolean } = {}) => {
      const { selectedId, dimmed } = live.current;
      const tilted = map.getPitch() > TILT_3D_DEG;
      const out: Feature<Point>[] = [];
      let selectedPos: LatLon | null = null;
      const now = performance.now();
      const alive = new Set<string>();
      for (const d of list) {
        const est = estimate(d, serverNow, cap);
        if (!est) continue;
        const a = d.a;
        alive.add(a.icao24);
        const pos = sm.place(a.icao24, a.time_position, est, now);
        if (a.icao24 === opts.skip) continue; // drawn by the other source this frame
        const sel = a.icao24 === selectedId;
        if (sel) selectedPos = pos;
        out.push({
          type: "Feature",
          geometry: { type: "Point", coordinates: [pos[1], pos[0]] },
          properties: {
            id: a.icao24, rot: a.track_deg ?? 0, ground: a.on_ground, sel,
            alt: altitude(d, serverNow, cap),
            // In 3D the plane is drawn as a model (or, until that loads, an extruded shape
            // in the air); its flat icon stays on the ground as a faint grey shadow.
            shadow: tilted && (!a.on_ground || models3D != null),
            kind: meshKind(a.aircraft_type, a.category), gs: a.velocity_ms, vs: a.vert_rate_ms, tp: a.time_position,
            dim: !!dimmed?.has(a.icao24),
            stale: a.last_contact != null && serverNow - a.last_contact > STALE_S,
            label: flightLabel(d),
          },
        });
      }
      if (opts.prune !== false) sm.prune(alive);
      return { out, selectedPos };
    };
    // 3D for one source: deck.gl models (loaded the first time the map tilts) plus
    // stems; cleared once when the map goes flat.
    const has3D: Record<string, boolean> = {};
    const set3D = (src: "local3d" | "world3d", points: Feature<Point>[]) => {
      const s = map.getSource(src) as GeoJSONSource | undefined;
      if (!s) return;
      const on = map.getPitch() > TILT_3D_DEG;
      if (on && !models3D && !modelsLoading) loadModels();
      const zoom = map.getZoom(), lat = map.getCenter().lat;
      if (on) s.setData(shapes3D(points, zoom, lat, !models3D));
      else if (has3D[src]) s.setData(empty());
      if (models3D) {
        if (on) models3D.set(src === "local3d" ? "local" : "world", points.map(toPlane3D), drawLength(zoom, lat, 0), colors3D());
        else if (has3D[src]) models3D.clear();
      }
      has3D[src] = on;
    };

    const setTrail = (head: LatLon | null) => {
      const src = map.getSource("trail") as GeoJSONSource | undefined;
      if (!src) return;
      const pts = [...live.current.trail, ...(head ? [head] : [])];
      src.setData(pts.length >= 2
        ? { type: "Feature", geometry: { type: "LineString", coordinates: pts.map(([la, lo]) => [lo, la]) }, properties: {} }
        : empty());
    };

    // deck.gl aircraft models, loaded on first tilt (keeps deck.gl out of the flat map).
    let models3D: Planes3D | null = null;
    let modelsLoading = false;
    const loadModels = () => {
      modelsLoading = true;
      import("../planes3d").then((m) => {
        models3D = m.createPlanes3D(map, {
          onClick: (id) => live.current.onSelect(id),
          onHover: (p, lngLat) => {
            map.getCanvas().style.cursor = p ? "pointer" : "";
            // setText, never setHTML: callsigns are untrusted.
            if (p && lngLat) tip.setLngLat(lngLat).setText(p.label).addTo(map);
            else tip.remove();
          },
        });
      }).catch(() => { /* stay on the extruded shapes */ });
    };
    const rgb = (hex: string): [number, number, number] =>
      [parseInt(hex.slice(1, 3), 16), parseInt(hex.slice(3, 5), 16), parseInt(hex.slice(5, 7), 16)];
    const colors3D = (): Colors3D => {
      const c = PLANE_COLORS[live.current.theme];
      return { air: rgb(c.air), sel: rgb(c.sel), dim: rgb(c.ground) };
    };
    const toPlane3D = (f: Feature<Point>): Plane3D => {
      const p = f.properties!;
      return {
        id: p.id, lon: f.geometry.coordinates[0], lat: f.geometry.coordinates[1], alt: p.alt, track: p.rot,
        gs: p.gs ?? null, vs: p.vs ?? null, tp: p.tp ?? null, kind: p.kind, sel: p.sel, dim: p.dim || p.stale, label: p.label,
      };
    };

    // Where the selected plane was drawn this frame (the camera follows this exact point).
    let selectedPos: LatLon | null = null;
    let selectedAlt = 0;   // its drawn altitude: in 3D the camera centres on the plane in the air
    const selectedWorld = () => {
      const { aircraft, world, selectedId } = live.current;
      if (!selectedId || aircraft.some((d) => d.a.icao24 === selectedId)) return null;
      return world.find((d) => d.a.icao24 === selectedId) ?? null;
    };

    // Boston planes, plus the selected worldwide plane: it moves to this fast
    // source so it glides as smoothly as the camera that follows it.
    const tickLocal = () => {
      if (!ready.current) return;
      const { aircraft, clockSkew } = live.current;
      const serverNow = Date.now() / 1000 + clockSkew;
      const loc = features(aircraft, serverNow, MAX_EXTRAPOLATE_S, localSmooth);
      const selW = selectedWorld();
      const w = selW ? features([selW], serverNow, WORLD_EXTRAPOLATE_S, worldSmooth, { prune: false }) : null;
      // A source can be briefly missing while MapLibre rebuilds the style (e.g. after
      // the GPU context is lost); skip the frame rather than crash the page.
      const pts = [...loc.out, ...(w?.out ?? [])];
      (map.getSource("local") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: pts } as FC);
      set3D("local3d", pts);
      selectedPos = loc.selectedPos ?? w?.selectedPos ?? null;
      selectedAlt = (pts.find((f) => f.properties?.sel)?.properties?.alt as number | undefined) ?? 0;
      setTrail(loc.selectedPos);
    };
    const tickWorld = () => {
      if (!ready.current) return;
      const { world, clockSkew } = live.current;
      const serverNow = Date.now() / 1000 + clockSkew;
      const res = features(world, serverNow, WORLD_EXTRAPOLATE_S, worldSmooth, { skip: selectedWorld()?.a.icao24 });
      (map.getSource("world") as GeoJSONSource | undefined)?.setData({ type: "FeatureCollection", features: res.out } as FC);
      set3D("world3d", res.out);
    };

    // Camera follow: fly in once, then re-centre on the plane every frame.
    let flyIn: { t0: number; from: [number, number]; z0: number; z1: number } | null = null;
    startFollow.current = () => {
      const c = map.getCenter();
      flyIn = { t0: performance.now(), from: [c.lng, c.lat], z0: map.getZoom(), z1: Math.min(13, Math.max(map.getZoom(), FOLLOW_ZOOM)) };
    };
    const following = () => live.current.follow && live.current.selectedId != null;
    const moveCamera = (t: number) => {
      if (!following() || !selectedPos) return;
      const [lat0, lon0] = selectedPos;
      let lat = lat0, lon = lon0;
      const padding = freePadding(map);
      // Tilted, a plane at height h appears over the ground point h x tan(pitch) further
      // along the view direction; centre on that point so the plane itself is mid-screen.
      let zoomCap = Infinity;
      if (map.getPitch() > TILT_3D_DEG && selectedAlt > 0) {
        const nm = (selectedAlt * Math.tan((map.getPitch() * Math.PI) / 180)) / 1852;
        const [la, lo] = project([lat0, lon0], map.getBearing(), nm * 3600, 1);
        lat = la; lon = lo;
        // ...and keep the camera above it (a plane at 20,000 ft is above a zoom-15 camera).
        zoomCap = maxFollowZoom(selectedAlt, map.getPitch(), map.getCanvas().clientHeight, lat0);
      }
      if (flyIn) {
        const k = easeInOut(Math.min(1, Math.max(0, (t - flyIn.t0) / FLY_IN_MS)));
        let dLon = lon - flyIn.from[0];
        if (dLon > 180) dLon -= 360; else if (dLon < -180) dLon += 360;
        map.jumpTo({
          center: [flyIn.from[0] + dLon * k, flyIn.from[1] + (lat - flyIn.from[1]) * k],
          zoom: Math.min(zoomCap, flyIn.z0 + (flyIn.z1 - flyIn.z0) * k),
          padding,
        });
        if (k >= 1) flyIn = null;
      } else {
        map.jumpTo({ center: [lon, lat], padding, ...(map.getZoom() > zoomCap ? { zoom: zoomCap } : {}) });
      }
    };
    // Grabbing the map means you want to look around: stop following.
    map.on("dragstart", () => { flyIn = null; if (live.current.follow) live.current.onFollowChange(false); });
    redraw.current = () => { tickLocal(); tickWorld(); };
    // One animation loop. It pauses by itself when the tab is hidden.
    let frame = 0, lastLocal = 0, lastWorld = 0;
    const loop = (t: number) => {
      // While following, redraw every frame so the plane and camera move together.
      if (following() || t - lastLocal >= LOCAL_FRAME_MS) { lastLocal = t; tickLocal(); }
      if (t - lastWorld >= WORLD_FRAME_MS) { lastWorld = t; tickWorld(); }
      moveCamera(t);
      frame = requestAnimationFrame(loop);
    };
    frame = requestAnimationFrame(loop);

    // Report the visible area so the server sends worldwide aircraft for it.
    // Debounced: a pan fires many events; the server only needs the final view.
    // Following moves the map every frame, so also report at least every 1.5 s.
    let viewTimer: number | undefined;
    let lastReport = 0;
    function reportView() {
      window.clearTimeout(viewTimer);
      const send = () => { lastReport = performance.now(); const c = map.getCenter(); live.current.onViewChange?.(visibleBox(map), [c.lat, c.lng], map.getZoom()); };
      if (performance.now() - lastReport > VIEW_REPORT_MAX_MS) send();
      else viewTimer = window.setTimeout(send, 300);
    }
    map.on("moveend", reportView);

    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(viewTimer);
      ready.current = false;
      map.remove();
      mapRef.current = null;
    };
  }, []);

  // Redraw immediately on new data or selection instead of waiting for the next tick.
  useEffect(() => {
    if (ready.current) redraw.current?.();
  }, [props.aircraft, props.world, props.selectedId, props.dimmed, props.trail]);

  // Theme switch: load the other basemap; "style.load" re-adds the aircraft layers.
  const firstTheme = useRef(props.theme);
  useEffect(() => {
    const map = mapRef.current;
    if (!map || props.theme === firstTheme.current) return;
    firstTheme.current = props.theme;
    ready.current = false;
    map.setStyle(STYLES[props.theme], { diff: false });
  }, [props.theme]);

  // Clicking a plane (or turning follow back on) flies the camera to it.
  useEffect(() => {
    if (props.follow && props.selectedId) startFollow.current?.();
  }, [props.selectedId, props.follow]);

  return <div ref={divRef} className="map" />;
}
