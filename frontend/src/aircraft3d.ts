/**
 * Low-poly aircraft built in code (no model files, nothing to license).
 * Units are metres at real size; nose = +x, left wing = +y, up = +z, which is what
 * deck.gl's SimpleMeshLayer expects in LNGLAT mode (mesh positions = metre offsets).
 * Flat-shaded triangles: each face gets its own normal, so the planes read as solid
 * shapes under deck's default lighting without textures.
 */
type V = [number, number, number];

const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: V, b: V) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

class Builder {
  pos: number[] = [];
  nrm: number[] = [];

  /** Triangle whose normal points away from `inside` (so lighting is right whatever
   *  order the corners were listed in). */
  tri(a: V, b: V, c: V, inside: V) {
    let n = cross(sub(b, a), sub(c, a));
    const len = Math.hypot(...n);
    if (len < 1e-9) return;   // degenerate (e.g. at a pointed nose)
    n = [n[0] / len, n[1] / len, n[2] / len];
    const mid: V = [(a[0] + b[0] + c[0]) / 3, (a[1] + b[1] + c[1]) / 3, (a[2] + b[2] + c[2]) / 3];
    if (dot(n, sub(mid, inside)) < 0) { [b, c] = [c, b]; n = [-n[0], -n[1], -n[2]]; }
    for (const p of [a, b, c]) { this.pos.push(...p); this.nrm.push(...n); }
  }

  quad(a: V, b: V, c: V, d: V, inside: V) { this.tri(a, b, c, inside); this.tri(a, c, d, inside); }

  /** Body of revolution along x, centred at y = yOff: stations
   *  [x, half-width, half-height, centre z]. */
  loft(stations: [number, number, number, number][], seg = 12, yOff = 0) {
    const rings = stations.map(([x, ry, rz, zc]) =>
      Array.from({ length: seg }, (_, i): V => {
        const t = (2 * Math.PI * i) / seg;
        return [x, yOff + ry * Math.cos(t), zc + rz * Math.sin(t)];
      }));
    for (let k = 0; k + 1 < rings.length; k++) {
      const inside: V = [(stations[k][0] + stations[k + 1][0]) / 2, yOff, (stations[k][3] + stations[k + 1][3]) / 2];
      for (let i = 0; i < seg; i++) {
        const j = (i + 1) % seg;
        this.quad(rings[k][i], rings[k][j], rings[k + 1][j], rings[k + 1][i], inside);
      }
    }
    // Close both ends with a fan; "inside" = a little way toward the neighbouring station.
    const last = rings.length - 1;
    for (const [k, nb] of [[0, 1], [last, last - 1]]) {
      const [x, , , zc] = stations[k];
      const c: V = [x, yOff, zc];
      const inside: V = [x + Math.sign(stations[nb][0] - x) * 0.05, yOff, zc];
      for (let i = 0; i < seg; i++) this.tri(c, rings[k][i], rings[k][(i + 1) % seg], inside);
    }
  }

  /** Solid slab between two outlines: `top` corners and the same corners moved by
   *  `thick` along `dir` (wings and tailplanes: dir = -z; fins: dir = y). */
  slab(top: V[], thick: number[], dir: V) {
    const bot = top.map((p, i): V => [p[0] + dir[0] * thick[i], p[1] + dir[1] * thick[i], p[2] + dir[2] * thick[i]]);
    const all = [...top, ...bot];
    const inside: V = [0, 1, 2].map((a) => all.reduce((s, p) => s + p[a], 0) / all.length) as V;
    const n = top.length;
    for (let i = 1; i + 1 < n; i++) {
      this.tri(top[0], top[i], top[i + 1], inside);
      this.tri(bot[0], bot[i], bot[i + 1], inside);
    }
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      this.quad(top[i], top[j], bot[j], bot[i], inside);
    }
  }

  /** Finished mesh, raised by `lift` metres so z = 0 is where the wheels touch the
   *  ground (planes on the ground then sit on it instead of sinking in). */
  mesh(lift = 0) {
    if (lift) for (let i = 2; i < this.pos.length; i += 3) this.pos[i] += lift;
    return {
      attributes: {
        POSITION: { value: new Float32Array(this.pos), size: 3 },
        NORMAL: { value: new Float32Array(this.nrm), size: 3 },
      },
    };
  }
}

const rad = (d: number) => (d * Math.PI) / 180;

/** One swept wing pair (or tailplane): root at |y| = y0, tip at |y| = semi. */
function wings(b: Builder, o: {
  y0: number; semi: number; rootLE: number; rootChord: number; tipChord: number;
  sweep: number; z: number; dihedral: number; tRoot: number; tTip: number;
}) {
  for (const s of [1, -1]) {
    const span = o.semi - o.y0;
    const tipLE = o.rootLE - span * Math.tan(rad(o.sweep));
    const zt = o.z + span * Math.tan(rad(o.dihedral));
    b.slab(
      [[o.rootLE, s * o.y0, o.z], [tipLE, s * o.semi, zt], [tipLE - o.tipChord, s * o.semi, zt], [o.rootLE - o.rootChord, s * o.y0, o.z]],
      [o.tRoot, o.tTip, o.tTip, o.tRoot], [0, 0, -1],
    );
  }
}

/** Vertical tail. */
function fin(b: Builder, o: { rootLE: number; rootChord: number; tipChord: number; z0: number; height: number; sweep: number; t: number }) {
  const tipLE = o.rootLE - o.height * Math.tan(rad(o.sweep));
  const z1 = o.z0 + o.height;
  b.slab(
    [[o.rootLE, o.t / 2, o.z0], [tipLE, o.t / 2, z1], [tipLE - o.tipChord, o.t / 2, z1], [o.rootLE - o.rootChord, o.t / 2, o.z0]],
    [o.t, o.t, o.t, o.t], [0, -1, 0],
  );
}

/** Airliner: length L, fuselage radius R, wingspan S, engines at these fractions of
 *  the half span (one per side each). */
function airliner(L: number, R: number, S: number, engineAt: number[]) {
  const b = new Builder();
  const h = L / 2;
  b.loft([
    [h, 0.05 * R, 0.05 * R, -0.15 * R],
    [h - 0.03 * L, 0.5 * R, 0.45 * R, -0.15 * R],
    [h - 0.07 * L, 0.85 * R, 0.85 * R, -0.05 * R],
    [h - 0.12 * L, R, R, 0],
    [-0.25 * L, R, R, 0],
    [-0.36 * L, 0.78 * R, 0.8 * R, 0.15 * R],
    [-0.46 * L, 0.4 * R, 0.45 * R, 0.45 * R],
    [-h, 0.1 * R, 0.12 * R, 0.6 * R],
  ]);
  const semi = S / 2, y0 = 0.9 * R, rootLE = 0.1 * L, rootChord = 0.2 * L, sweep = 27;
  const wingZ = -0.45 * R, dihedral = 5;
  wings(b, { y0, semi, rootLE, rootChord, tipChord: 0.045 * L, sweep, z: wingZ, dihedral, tRoot: 0.18 * R, tTip: 0.06 * R });
  // Tailplane and fin.
  wings(b, { y0: 0.3 * R, semi: 0.17 * S, rootLE: -0.33 * L, rootChord: 0.1 * L, tipChord: 0.04 * L, sweep: 32, z: 0.35 * R, dihedral: 5, tRoot: 0.1 * R, tTip: 0.05 * R });
  fin(b, { rootLE: -0.3 * L, rootChord: 0.16 * L, tipChord: 0.06 * L, z0: 0.6 * R, height: 0.17 * L, sweep: 38, t: 0.12 * R });
  // Engines hang under the wing, nacelle ahead of the leading edge.
  for (const f of engineAt) {
    for (const s of [1, -1]) {
      const y = s * f * semi;
      const le = rootLE - (Math.abs(y) - y0) * Math.tan(rad(sweep));
      const zc = wingZ + (Math.abs(y) - y0) * Math.tan(rad(dihedral)) - 0.6 * R;
      const r = 0.55 * R, front = le + 0.07 * L, back = front - 0.12 * L;
      b.loft([
        [front, 0.85 * r, 0.85 * r, zc], [front - 0.01 * L, r, r, zc],
        [back + 0.02 * L, r, r, zc], [back, 0.6 * r, 0.6 * r, zc],
      ], 10, y);
    }
  }
  return b.mesh(1.67 * R);   // engines hang lowest: ~0.5 m clearance
}

/** Light single-engine plane (high wing, like a Cessna 172). */
function lightPlane() {
  const b = new Builder();
  const R = 0.62;
  b.loft([
    [4.1, 0.25, 0.25, 0], [3.7, 0.55, 0.55, 0], [2.6, R, 0.75, 0.1], [0.2, R, 0.75, 0.15],
    [-1.8, 0.4, 0.45, 0.2], [-4.0, 0.12, 0.18, 0.3], [-4.2, 0.05, 0.08, 0.3],
  ]);
  wings(b, { y0: 0, semi: 5.5, rootLE: 1.6, rootChord: 1.6, tipChord: 1.2, sweep: 0, z: 0.95, dihedral: 1.7, tRoot: 0.16, tTip: 0.1 });
  wings(b, { y0: 0.1, semi: 1.7, rootLE: -3.0, rootChord: 1.1, tipChord: 0.8, sweep: 5, z: 0.3, dihedral: 0, tRoot: 0.08, tTip: 0.05 });
  fin(b, { rootLE: -2.6, rootChord: 1.5, tipChord: 0.7, z0: 0.35, height: 1.4, sweep: 30, t: 0.08 });
  return b.mesh(1.2);
}

/** Helicopter: cabin, tail boom, fin and a rotor disc. */
function helicopter() {
  const b = new Builder();
  b.loft([
    [3.4, 0.2, 0.25, -0.1], [3.0, 0.8, 0.85, 0], [1.8, 1.1, 1.15, 0.1], [-0.6, 1.0, 1.05, 0.15],
    [-1.4, 0.45, 0.5, 0.45], [-2.0, 0.2, 0.22, 0.6], [-6.4, 0.14, 0.16, 0.75], [-6.6, 0.06, 0.08, 0.75],
  ]);
  fin(b, { rootLE: -5.6, rootChord: 1.0, tipChord: 0.6, z0: 0.75, height: 1.3, sweep: 30, t: 0.08 });
  // Main rotor: two crossed blades (a solid disc hid the whole cabin).
  for (const ang of [20, 110]) {
    const t = rad(ang), c = Math.cos(t), s = Math.sin(t), half = 5.3, w = 0.18;
    const corner = (u: number, v: number): V => [0.5 + u * c - v * s, u * s + v * c, 1.75];
    b.slab([corner(half, w), corner(-half, w), corner(-half, -w), corner(half, -w)], [0.06, 0.06, 0.06, 0.06], [0, 0, -1]);
  }
  return b.mesh(1.4);
}

export type MeshKind = "jet" | "heavy" | "quad" | "bizjet" | "light" | "heli";

/** Real length (m) of each mesh, so the page can scale them to a screen size. */
export const MESH_LENGTH: Record<MeshKind, number> = {
  jet: 37.6, heavy: 64, quad: 70, bizjet: 37.6, light: 8.3, heli: 13,
};

/** How big each kind is drawn relative to a jet (real ratios would make light
 *  aircraft invisible, so they're squeezed together). */
export const DRAW_SCALE: Record<MeshKind, number> = {
  jet: 1, heavy: 1.35, quad: 1.45, bizjet: 0.6, light: 0.55, heli: 0.55,
};

let cache: Record<MeshKind, ReturnType<Builder["mesh"]>> | null = null;
export function meshes() {
  if (!cache) {
    const jet = airliner(37.6, 1.98, 35.8, [0.32]);
    cache = {
      jet, bizjet: jet,
      heavy: airliner(64, 3.1, 61, [0.34]),
      quad: airliner(70, 3.25, 64.4, [0.32, 0.6]),
      light: lightPlane(),
      heli: helicopter(),
    };
  }
  return cache;
}

const QUAD = /^(B74|A38|A34|A124|C5M|IL76|B52)/;
const HEAVY = /^(B76|B77|B78|A30|A31[0-9]$|A33|A35|MD11|DC10|C17|KC10|KC46|A400|B75)/;
const BIZ = /^(C25|C5[0-9]|C56|C68|C700|C750|CL30|CL35|CL60|GLF|GL5|GL6|GL7|GLEX|G280|FA[0-9]|F2TH|F900|E50P|E55P|E545|E550|LJ|H25|PC24|HA4T|BE40)/;
const LIGHT = /^(C1[0-9]{2}|C2[0-9]{2}|C3|PA|P28|P32|SR2|DA[0-9]|BE[0-9]|M20|PC12|TBM|PC6|DHC2|DHC3|AA5|RV|GLAS|CH7|TB[0-9])/;
const HELI = /^(EC|H1[0-9]|H60|R22|R44|R66|S76|S92|AS3|AS5|B06|B407|B412|B429|A109|A119|A139|A169|AW|EH10|UH|MD5|MD9)/;

/** Which mesh fits this aircraft, from its ICAO type code and ADS-B category. */
export function meshKind(type: string | null | undefined, category: number | null | undefined): MeshKind {
  const t = (type ?? "").toUpperCase();
  if (category === 8 || HELI.test(t)) return "heli";
  if (QUAD.test(t)) return "quad";
  if (HEAVY.test(t) || category === 6) return "heavy";
  if (BIZ.test(t)) return "bizjet";
  if (category === 1 || LIGHT.test(t)) return "light";
  if (category === 2) return "bizjet";
  return "jet";
}
