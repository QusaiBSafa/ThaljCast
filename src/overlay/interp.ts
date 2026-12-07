/**
 * Smooth, overshoot-free resampling of gridded fields.
 *
 * Precipitation fields are mostly zero with sharp-edged wet patches, so a classic bicubic
 * (Catmull-Rom) kernel rings: it makes negative values next to an edge and spurious peaks that
 * would show up as extra contour bands. Bilinear has no overshoot but leaves visible diamond and
 * staircase shapes when a 0.25 or 0.5 degree grid is blown up to screen size.
 *
 * This uses a separable monotone cubic Hermite spline (Fritsch-Butland slopes: harmonic mean of the
 * two neighbouring differences, zero at local extrema). Along each axis the curve passes through
 * every grid value, is C1-smooth, and never leaves the range of the two values it sits between.
 * Applied first along x and then along y, every output therefore lies within the min..max of the
 * surrounding 4x4 grid values: no negatives, no invented maxima, and grid values are kept exactly.
 */

/** Monotone slopes for a 1D series of uniformly spaced samples. */
function slopes(y: ArrayLike<number>, n: number, out: Float64Array): void {
  if (n < 2) {
    if (n === 1) out[0] = 0;
    return;
  }
  let prev = y[1] - y[0];
  out[0] = prev;
  for (let i = 1; i < n - 1; i++) {
    const next = y[i + 1] - y[i];
    out[i] = prev * next > 0 ? (2 * prev * next) / (prev + next) : 0;
    prev = next;
  }
  out[n - 1] = prev;
}

/** Precomputed position of each output sample along one axis: left index and Hermite weights. */
interface AxisPlan {
  i0: Int32Array;
  h00: Float64Array;
  h10: Float64Array;
  h01: Float64Array;
  h11: Float64Array;
}

function plan(positions: ArrayLike<number>, n: number): AxisPlan {
  const m = positions.length;
  const p: AxisPlan = {
    i0: new Int32Array(m),
    h00: new Float64Array(m),
    h10: new Float64Array(m),
    h01: new Float64Array(m),
    h11: new Float64Array(m),
  };
  for (let k = 0; k < m; k++) {
    const u = Math.min(Math.max(positions[k], 0), Math.max(0, n - 1));
    const i = n < 2 ? 0 : Math.min(Math.floor(u), n - 2);
    const t = n < 2 ? 0 : u - i;
    const t2 = t * t;
    const t3 = t2 * t;
    p.i0[k] = i;
    p.h00[k] = 2 * t3 - 3 * t2 + 1;
    p.h10[k] = t3 - 2 * t2 + t;
    p.h01[k] = -2 * t3 + 3 * t2;
    p.h11[k] = t3 - t2;
  }
  return p;
}

function evalAxis(y: ArrayLike<number>, d: Float64Array, n: number, pl: AxisPlan, k: number): number {
  const i = pl.i0[k];
  if (n < 2) return y[0];
  return pl.h00[k] * y[i] + pl.h10[k] * d[i] + pl.h01[k] * y[i + 1] + pl.h11[k] * d[i + 1];
}

/**
 * Resamples a row-major field (ny rows of nx values) at fractional grid positions.
 * `xs` are column positions (0..nx-1), `ys` row positions (0..ny-1); positions outside are clamped
 * to the edge. Non-finite inputs are replaced by `missing` (default 0, i.e. no precipitation; pass
 * NaN to let gaps propagate, e.g. for the freezing level). Output is ys.length rows of xs.length values.
 */
export function resampleMonotone(
  field: ArrayLike<number>,
  nx: number,
  ny: number,
  xs: ArrayLike<number>,
  ys: ArrayLike<number>,
  missing = 0,
): Float32Array {
  const NX = xs.length;
  const NY = ys.length;
  const px = plan(xs, nx);
  const py = plan(ys, ny);
  // Pass 1: along x, for every source row
  const tmp = new Float64Array(ny * NX);
  const row = new Float64Array(nx);
  const d = new Float64Array(Math.max(nx, ny));
  for (let y = 0; y < ny; y++) {
    for (let x = 0; x < nx; x++) {
      const v = field[y * nx + x];
      row[x] = Number.isFinite(v) ? v : missing;
    }
    slopes(row, nx, d);
    for (let k = 0; k < NX; k++) tmp[y * NX + k] = evalAxis(row, d, nx, px, k);
  }
  // Pass 2: along y, for every output column
  const out = new Float32Array(NY * NX);
  const col = new Float64Array(ny);
  for (let k = 0; k < NX; k++) {
    for (let y = 0; y < ny; y++) col[y] = tmp[y * NX + k];
    slopes(col, ny, d);
    for (let j = 0; j < NY; j++) out[j * NX + k] = evalAxis(col, d, ny, py, j);
  }
  return out;
}

/** Upsamples by an integer factor: output is ((ny-1)*f+1) x ((nx-1)*f+1), grid values kept exactly. */
export function upsampleMonotone(field: ArrayLike<number>, nx: number, ny: number, factor: number): Float32Array {
  const NX = (nx - 1) * factor + 1;
  const NY = (ny - 1) * factor + 1;
  const xs = new Float64Array(NX);
  const ys = new Float64Array(NY);
  for (let i = 0; i < NX; i++) xs[i] = i / factor;
  for (let j = 0; j < NY; j++) ys[j] = j / factor;
  return resampleMonotone(field, nx, ny, xs, ys);
}

/**
 * Value at one lon/lat with the same monotone cubic used to draw the map, so a tapped point agrees
 * with the colour under it. NaN outside the grid.
 */
export function sampleMonotoneAt(
  field: ArrayLike<number>,
  g: { lat0: number; lon0: number; dlat: number; dlon: number; nx: number; ny: number },
  lon: number,
  lat: number,
): number {
  const fx = (lon - g.lon0) / g.dlon;
  const fy = (lat - g.lat0) / g.dlat;
  if (!(fx >= 0 && fy >= 0 && fx <= g.nx - 1 && fy <= g.ny - 1)) return NaN;
  return resampleMonotone(field, g.nx, g.ny, [fx], [fy])[0];
}
