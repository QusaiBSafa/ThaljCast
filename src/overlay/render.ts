import type { TcfGrid } from "@/lib/tcf";
import { gridBounds, invMercY, mercY } from "@/lib/grid";
import { upsampleMonotone } from "./interp";
import { hexToRgb } from "./palette";

export interface RenderOptions {
  thresholds: number[];
  /** Hex colours, one per threshold. */
  colors: string[];
  /** Overall opacity, 0..1. */
  alpha: number;
  /** Days 8-15: two coarse classes, hatching and a dashed outline instead of fine bands. */
  uncertain: boolean;
}

/**
 * Raster fallback for the overlay (the default is vector contours, see vectorLayer.ts; this path is
 * used with ?overlay=raster or if contouring fails).
 * Turns a gridded field into an RGBA image covering the grid's bounding box.
 * The image is laid out in Web Mercator space (rows are linear in mercator y), so MapLibre's
 * four-corner image source places it exactly. The field is first upsampled 4x with the monotone
 * cubic from interp.ts (no overshoot), then sampled bilinearly per pixel, which removes the
 * diamond-shaped artefacts plain bilinear left at the grid scale. The lowest class fades in over its
 * last 20 percent for a soft edge.
 */
export class FieldRenderer {
  readonly width: number;
  readonly height: number;
  readonly west: number;
  readonly east: number;
  readonly north: number;
  readonly south: number;
  private readonly i00: Int32Array;
  private readonly tx: Float32Array;
  private readonly ty: Float32Array;
  private readonly nx: number;
  private readonly ny: number;
  private readonly srcNx: number;
  private readonly srcNy: number;
  private readonly refine: number;

  constructor(grid: TcfGrid, width: number, refine = 4) {
    const b = gridBounds(grid);
    this.west = b.west;
    this.east = b.east;
    this.north = b.north;
    this.south = b.south;
    this.refine = refine;
    this.srcNx = grid.nx;
    this.srcNy = grid.ny;
    this.nx = (grid.nx - 1) * refine + 1;
    this.ny = (grid.ny - 1) * refine + 1;
    const yN = mercY(b.north);
    const yS = mercY(b.south);
    const lonSpan = ((b.east - b.west) * Math.PI) / 180;
    this.width = width;
    this.height = Math.max(8, Math.round((width * (yN - yS)) / lonSpan));
    const n = this.width * this.height;
    this.i00 = new Int32Array(n);
    this.tx = new Float32Array(n);
    this.ty = new Float32Array(n);
    for (let y = 0; y < this.height; y++) {
      const lat = invMercY(yN + ((y + 0.5) / this.height) * (yS - yN));
      const fy = Math.min(Math.max(((lat - grid.lat0) / grid.dlat) * refine, 0), this.ny - 1.0001);
      const y0 = Math.floor(fy);
      for (let x = 0; x < this.width; x++) {
        const lon = b.west + ((x + 0.5) / this.width) * (b.east - b.west);
        const fx = Math.min(Math.max(((lon - grid.lon0) / grid.dlon) * refine, 0), this.nx - 1.0001);
        const x0 = Math.floor(fx);
        const i = y * this.width + x;
        this.i00[i] = y0 * this.nx + x0;
        this.tx[i] = fx - x0;
        this.ty[i] = fy - y0;
      }
    }
  }

  /** Corners for MapLibre, in the order top-left, top-right, bottom-right, bottom-left. */
  get coordinates(): [[number, number], [number, number], [number, number], [number, number]] {
    return [
      [this.west, this.north],
      [this.east, this.north],
      [this.east, this.south],
      [this.west, this.south],
    ];
  }

  private sample(field: Float32Array, i: number): number {
    const k = this.i00[i];
    const a = field[k];
    const b = field[k + 1];
    const c = field[k + this.nx];
    const d = field[k + this.nx + 1];
    const tx = this.tx[i];
    const top = a + (b - a) * tx;
    const bot = c + (d - c) * tx;
    return top + (bot - top) * this.ty[i];
  }

  render(raw: Float32Array, opts: RenderOptions): ImageData {
    const field = upsampleMonotone(raw, this.srcNx, this.srcNy, this.refine);
    const { width: W, height: H } = this;
    const out = new ImageData(W, H);
    const px = out.data;
    const th = opts.thresholds;
    const rgb = opts.colors.map(hexToRgb);
    const t0 = th[0];
    // cls: -1 below threshold, otherwise class index (0..5, or 0..1 when uncertain)
    const cls = new Int8Array(W * H).fill(-1);
    const soft = new Float32Array(W * H);
    for (let i = 0; i < W * H; i++) {
      const v = this.sample(field, i);
      if (!(v > 0)) continue;
      if (v >= t0) {
        if (opts.uncertain) cls[i] = v >= th[3] ? 1 : 0;
        else {
          let c = 0;
          while (c + 1 < th.length && v >= th[c + 1]) c++;
          cls[i] = c;
        }
        soft[i] = 1;
      } else if (v > t0 * 0.8) {
        soft[i] = (v - t0 * 0.8) / (t0 * 0.2);
      }
    }
    const lowRgb = rgb[opts.uncertain ? 1 : 0];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const i = y * W + x;
        const c = cls[i];
        const o = i * 4;
        if (c < 0) {
          if (soft[i] > 0) {
            px[o] = lowRgb[0];
            px[o + 1] = lowRgb[1];
            px[o + 2] = lowRgb[2];
            px[o + 3] = Math.round(255 * opts.alpha * soft[i] * (opts.uncertain ? 0.35 : 0.9));
          }
          continue;
        }
        let col = rgb[opts.uncertain ? (c === 1 ? 3 : 1) : c];
        let a = opts.alpha;
        if (opts.uncertain) {
          a *= c === 1 ? 0.62 : 0.42;
          if ((x + y) % 9 < 2) a *= 0.45; // diagonal hatching
        }
        // Outline at the edge of "any precipitation"
        const edge =
          (x > 0 && cls[i - 1] < 0) ||
          (x < W - 1 && cls[i + 1] < 0) ||
          (y > 0 && cls[i - W] < 0) ||
          (y < H - 1 && cls[i + W] < 0);
        if (edge && (!opts.uncertain || (x + y) % 8 < 5)) {
          col = [Math.round(col[0] * 0.62), Math.round(col[1] * 0.62), Math.round(col[2] * 0.72)];
          a = Math.min(1, opts.alpha + 0.15);
        }
        px[o] = col[0];
        px[o + 1] = col[1];
        px[o + 2] = col[2];
        px[o + 3] = Math.round(255 * a);
      }
    }
    return out;
  }
}
