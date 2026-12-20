/**
 * 3D aircraft for the tilted map: deck.gl SimpleMeshLayer drawn inside MapLibre
 * (interleaved, so planes and 3D buildings hide each other correctly). Loaded lazily
 * by MapView the first time the map is tilted, so the flat map never downloads deck.gl.
 *
 * Attitude comes from the data, smoothed so it doesn't jump at each report:
 * - yaw = track (direction of travel),
 * - pitch = flight-path angle from vertical rate vs ground speed, plus ~2 degrees
 *   because wings fly slightly nose-up,
 * - roll = bank for the turn rate measured between position reports:
 *   tan(bank) = speed x turn rate / g (a coordinated turn).
 */
import { MapboxOverlay } from "@deck.gl/mapbox";
import { SimpleMeshLayer } from "@deck.gl/mesh-layers";
import type { PickingInfo } from "@deck.gl/core";
import type { IControl, Map as GLMap } from "maplibre-gl";
import { DRAW_SCALE, MESH_LENGTH, meshes, type MeshKind } from "./aircraft3d";

export interface Plane3D {
  id: string;
  lon: number;
  lat: number;
  alt: number;           // metres
  track: number;         // degrees clockwise from north
  gs: number | null;     // m/s
  vs: number | null;     // m/s
  tp: number | null;     // time of the position report (s)
  kind: MeshKind;
  sel: boolean;
  dim: boolean;
  label: string;
}

type RGB = [number, number, number];
export interface Colors3D { air: RGB; sel: RGB; dim: RGB }

const G = 9.81;
const MAX_BANK = 35;
const SMOOTH_S = 1.2;          // shown attitude closes on the target with this time constant
const MAX_RATE_GAP_S = 30;     // turn rate only from reports at most this far apart
const MIN_RATE = 0.3;          // deg/s: slower than this is noise, fly level

interface Att { track: number; tp: number; rate: number; pitch: number; bank: number; t: number }

const wrap = (d: number) => ((d + 540) % 360) - 180;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function createPlanes3D(map: GLMap, handlers: {
  onClick: (id: string) => void;
  onHover: (p: Plane3D | null, lngLat: [number, number] | null) => void;
}) {
  // deck.gl 9.4 still reads MapLibre's private `map.transform` (gone in MapLibre 6) to
  // turn MapLibre's near/far planes into its own units: it only needs the map's height
  // in CSS pixels there (the other reads are for terrain, which Flive doesn't use).
  if (!(map as unknown as { transform?: object }).transform) {
    Object.defineProperty(map, "transform", { configurable: true, get: () => ({ height: map.getCanvas().clientHeight }) });
  }
  const overlay = new MapboxOverlay({ interleaved: true, layers: [] });
  map.addControl(overlay as unknown as IControl);
  const att = new Map<string, Att>();
  const data: Record<"local" | "world", Plane3D[]> = { local: [], world: [] };
  let colors: Colors3D = { air: [227, 231, 236], sel: [76, 155, 232], dim: [113, 122, 133] };
  let lenM = 1000;

  /** Smoothed [pitch nose-up, bank right] for one plane, in degrees. */
  function attitude(p: Plane3D, now: number): [number, number] {
    const a = att.get(p.id);
    const gs = Math.max(p.gs ?? 0, 30);
    const fpa = p.vs != null ? (Math.atan2(p.vs, gs) * 180) / Math.PI : 0;
    const pitchT = p.alt > 0 ? clamp(fpa + 2, -12, 18) : 0;
    let rate = a?.rate ?? 0;
    if (a && p.tp != null && p.tp !== a.tp) {
      const dt = p.tp - a.tp;
      const r = dt > 0 && dt <= MAX_RATE_GAP_S ? clamp(wrap(p.track - a.track) / dt, -6, 6) : 0;
      rate = 0.5 * rate + 0.5 * r;
    }
    const omega = Math.abs(rate) < MIN_RATE || p.alt <= 0 ? 0 : (rate * Math.PI) / 180;
    const bankT = clamp((Math.atan((gs * omega) / G) * 180) / Math.PI, -MAX_BANK, MAX_BANK);
    if (!a) {
      att.set(p.id, { track: p.track, tp: p.tp ?? 0, rate: 0, pitch: pitchT, bank: 0, t: now });
      return [pitchT, 0];
    }
    const k = 1 - Math.exp(-Math.max(0, now - a.t) / 1000 / SMOOTH_S);
    a.pitch += (pitchT - a.pitch) * k;
    a.bank += (bankT - a.bank) * k;
    a.rate = rate;
    a.t = now;
    if (p.tp != null && p.tp !== a.tp) { a.track = p.track; a.tp = p.tp; }
    return [a.pitch, a.bank];
  }

  function layers() {
    const now = performance.now();
    const out: SimpleMeshLayer<Plane3D & { o: [number, number, number] }>[] = [];
    const m = meshes();
    for (const src of ["world", "local"] as const) {
      const byKind = new Map<MeshKind, (Plane3D & { o: [number, number, number] })[]>();
      for (const p of data[src]) {
        const [pitch, bank] = attitude(p, now);
        // deck.gl orientation: [pitch (positive = nose DOWN), yaw (from east, counter-clockwise), roll (positive = left wing up = bank right)]
        const o: [number, number, number] = [-pitch, 90 - p.track, bank];
        const list = byKind.get(p.kind) ?? [];
        list.push({ ...p, o });
        byKind.set(p.kind, list);
      }
      for (const [kind, list] of byKind) {
        out.push(new SimpleMeshLayer<Plane3D & { o: [number, number, number] }>({
          id: `planes3d-${src}-${kind}`,
          data: list,
          mesh: m[kind],
          // Screen-sized when zoomed out; never smaller than real size when zoomed right in.
          sizeScale: Math.max(1, (lenM * DRAW_SCALE[kind]) / MESH_LENGTH[kind]),
          getPosition: (d) => [d.lon, d.lat, d.alt],
          getOrientation: (d) => d.o,
          getScale: (d) => (d.sel ? [1.3, 1.3, 1.3] : [1, 1, 1]),
          getColor: (d) => (d.sel ? colors.sel : d.dim ? colors.dim : colors.air),
          pickable: true,
          onClick: (info: PickingInfo<Plane3D>) => { if (info.object) handlers.onClick(info.object.id); return true; },
          onHover: (info: PickingInfo<Plane3D>) => handlers.onHover(info.object ?? null, info.coordinate ? [info.coordinate[0], info.coordinate[1]] : null),
        }));
      }
    }
    return out;
  }

  return {
    /** Planes for one source and the drawn length of a jet in metres (from zoom). */
    set(src: "local" | "world", planes: Plane3D[], len: number, c: Colors3D) {
      data[src] = planes;
      lenM = len;
      colors = c;
      overlay.setProps({ layers: layers() });
      if (att.size > planes.length + data.local.length + data.world.length + 500) {
        const alive = new Set([...data.local, ...data.world].map((p) => p.id));
        for (const id of att.keys()) if (!alive.has(id)) att.delete(id);
      }
    },
    clear() {
      data.local = [];
      data.world = [];
      overlay.setProps({ layers: [] });
    },
    /** Is there a 3D plane under this screen point? (so a click there doesn't deselect) */
    hit(x: number, y: number) {
      return !!overlay.pickObject({ x, y, radius: 4 });
    },
  };
}

export type Planes3D = ReturnType<typeof createPlanes3D>;
