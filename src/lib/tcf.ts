/**
 * TCF ("ThaljCast Field"): compact binary forecast grids.
 *
 * This file is the contract between the data pipeline (scripts/ingest, which
 * writes TCF) and the app (which reads it). It has no Node or browser
 * dependencies, so both sides import it. Compression (gzip) is applied outside:
 * Node's zlib in the pipeline, DecompressionStream in the browser.
 *
 * Layout:
 *   bytes 0..3    magic "TCF1"
 *   bytes 4..7    uint32 LE  header length N
 *   bytes 8..8+N  UTF-8 JSON header (TcfHeader), then zero padding to 4 bytes
 *   data          for each var, for each time: ny*nx uint16 LE, row-major,
 *                 north to south, west to east
 *
 * A uint16 value q decodes to q * scale + offset. 65535 means "missing".
 * Every "time" is the VALID time, i.e. the END of the accumulation window.
 */

export const TCF_MAGIC = "TCF1";
export const TCF_MISSING = 65535;

export interface TcfGrid {
  /** Latitude of row 0 (northern edge), degrees. */
  lat0: number;
  /** Longitude of column 0 (western edge), degrees. */
  lon0: number;
  /** Latitude step per row (negative: rows run north to south). */
  dlat: number;
  /** Longitude step per column (positive). */
  dlon: number;
  ny: number;
  nx: number;
}

export interface TcfVarSpec {
  name: string;
  unit: string;
  scale: number;
  offset: number;
  /** "step": amount accumulated in the step ending at the time. Omitted for instantaneous values. */
  accum?: "step";
}

export interface TcfHeader {
  grid: TcfGrid;
  /** ISO 8601 UTC valid times, e.g. "2026-12-07T03:00Z". */
  times: string[];
  vars: (TcfVarSpec & { type: "u16" })[];
  missing: number;
}

export interface TcfEncodeInput {
  grid: TcfGrid;
  times: string[];
  vars: {
    spec: TcfVarSpec;
    /** One Float32Array per time (length ny*nx). NaN means missing. */
    data: Float32Array[];
  }[];
}

export function encodeTcf(input: TcfEncodeInput): Uint8Array {
  const { grid, times, vars } = input;
  const n = grid.ny * grid.nx;
  for (const v of vars) {
    if (v.data.length !== times.length) {
      throw new Error(`var ${v.spec.name}: ${v.data.length} slices for ${times.length} times`);
    }
    for (const slice of v.data) {
      if (slice.length !== n) throw new Error(`var ${v.spec.name}: slice length ${slice.length}, expected ${n}`);
    }
  }
  const header: TcfHeader = {
    grid,
    times,
    vars: vars.map((v) => ({ ...v.spec, type: "u16" as const })),
    missing: TCF_MISSING,
  };
  const headerBytes = new TextEncoder().encode(JSON.stringify(header));
  const padded = Math.ceil(headerBytes.length / 4) * 4;
  const dataBytes = vars.length * times.length * n * 2;
  const out = new Uint8Array(8 + padded + dataBytes);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < 4; i++) out[i] = TCF_MAGIC.charCodeAt(i);
  dv.setUint32(4, headerBytes.length, true);
  out.set(headerBytes, 8);
  let p = 8 + padded;
  for (const v of vars) {
    const { scale, offset } = v.spec;
    for (const slice of v.data) {
      for (let i = 0; i < n; i++) {
        const x = slice[i];
        let q = TCF_MISSING;
        if (Number.isFinite(x)) {
          q = Math.round((x - offset) / scale);
          if (q < 0) q = 0;
          else if (q > TCF_MISSING - 1) q = TCF_MISSING - 1;
        }
        dv.setUint16(p, q, true);
        p += 2;
      }
    }
  }
  return out;
}

export class TcfFile {
  readonly header: TcfHeader;
  private readonly bytes: Uint8Array;
  private readonly dataStart: number;
  private readonly cache = new Map<string, Float32Array>();

  constructor(bytes: Uint8Array) {
    if (bytes.length < 8) throw new Error("TCF: file too short");
    for (let i = 0; i < 4; i++) {
      if (bytes[i] !== TCF_MAGIC.charCodeAt(i)) throw new Error("TCF: bad magic");
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const n = dv.getUint32(4, true);
    if (8 + n > bytes.length) throw new Error("TCF: header exceeds file");
    this.header = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + n))) as TcfHeader;
    this.dataStart = 8 + Math.ceil(n / 4) * 4;
    this.bytes = bytes;
    const g = this.header.grid;
    const expected =
      this.dataStart + this.header.vars.length * this.header.times.length * g.ny * g.nx * 2;
    if (bytes.length < expected) throw new Error(`TCF: truncated (${bytes.length} < ${expected})`);
  }

  get times(): string[] {
    return this.header.times;
  }

  hasVar(name: string): boolean {
    return this.header.vars.some((v) => v.name === name);
  }

  /** Decoded slice for one variable at one time index. NaN marks missing cells. Cached. */
  get(name: string, t: number): Float32Array {
    const key = `${name}:${t}`;
    const hit = this.cache.get(key);
    if (hit) return hit;
    const vi = this.header.vars.findIndex((v) => v.name === name);
    if (vi < 0) throw new Error(`TCF: no variable "${name}"`);
    if (t < 0 || t >= this.header.times.length) throw new Error(`TCF: time index ${t} out of range`);
    const spec = this.header.vars[vi];
    const g = this.header.grid;
    const n = g.ny * g.nx;
    const start = this.dataStart + (vi * this.header.times.length + t) * n * 2;
    const dv = new DataView(this.bytes.buffer, this.bytes.byteOffset + start, n * 2);
    const out = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const q = dv.getUint16(i * 2, true);
      out[i] = q === this.header.missing ? NaN : q * spec.scale + spec.offset;
    }
    this.cache.set(key, out);
    return out;
  }
}

export function parseTcf(data: ArrayBuffer | Uint8Array): TcfFile {
  return new TcfFile(data instanceof Uint8Array ? data : new Uint8Array(data));
}
