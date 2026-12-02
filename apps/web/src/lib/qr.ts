/**
 * Compact pure-TypeScript ISO/IEC 18004 Byte-mode QR code generator (Versions 2-8).
 * Zero external dependencies; outputs module matrix and SVG path for crisp rendering.
 */

export interface QrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

interface VersionSpec {
  version: number;
  ecLevel: 'M' | 'L';
  ecBits: number; // M = 0b00, L = 0b01
  dataCap: number; // total data codewords
  blocks: number;
  blockData: number;
  blockEc: number;
  align: number[];
  remainder: number;
}

const SPECS: VersionSpec[] = [
  { version: 2, ecLevel: 'M', ecBits: 0b00, dataCap: 28, blocks: 1, blockData: 28, blockEc: 16, align: [6, 18], remainder: 7 },
  { version: 3, ecLevel: 'M', ecBits: 0b00, dataCap: 44, blocks: 1, blockData: 44, blockEc: 26, align: [6, 22], remainder: 7 },
  { version: 4, ecLevel: 'M', ecBits: 0b00, dataCap: 64, blocks: 2, blockData: 32, blockEc: 18, align: [6, 26], remainder: 7 },
  { version: 5, ecLevel: 'M', ecBits: 0b00, dataCap: 86, blocks: 2, blockData: 43, blockEc: 24, align: [6, 30], remainder: 7 },
  { version: 6, ecLevel: 'L', ecBits: 0b01, dataCap: 136, blocks: 2, blockData: 68, blockEc: 18, align: [6, 34], remainder: 7 },
  { version: 7, ecLevel: 'L', ecBits: 0b01, dataCap: 156, blocks: 2, blockData: 78, blockEc: 20, align: [6, 22, 38], remainder: 0 },
  { version: 8, ecLevel: 'L', ecBits: 0b01, dataCap: 194, blocks: 2, blockData: 97, blockEc: 24, align: [6, 24, 42], remainder: 0 },
];

// GF(256) log/antilog tables with primitive polynomial 0x11d.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
}

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGenerator(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsEncode(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGenerator(ecCount);
  const res = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ res[0];
    res.copyWithin(0, 1);
    res[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        res[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return res;
}

function formatBits(ecBits: number, mask: number): number {
  const data = (ecBits << 3) | mask;
  let rem = data << 10;
  for (let bit = 14; bit >= 10; bit--) {
    if ((rem >> bit) & 1) rem ^= 0x537 << (bit - 10);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function versionBits(version: number): number {
  let rem = version << 12;
  for (let bit = 17; bit >= 12; bit--) {
    if ((rem >> bit) & 1) rem ^= 0x1f25 << (bit - 12);
  }
  return (version << 12) | rem;
}

const MASK_FN: ((r: number, c: number) => boolean)[] = [
  (r, c) => (r + c) % 2 === 0,
  (r) => r % 2 === 0,
  (_r, c) => c % 3 === 0,
  (r, c) => (r + c) % 3 === 0,
  (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
  (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
  (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
  (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
];

function penaltyScore(m: boolean[][]): number {
  const n = m.length;
  let score = 0;
  // Rule 1: 5+ consecutive same-color modules in rows/cols
  for (let r = 0; r < n; r++) {
    let runR = 1;
    let runC = 1;
    for (let c = 1; c < n; c++) {
      if (m[r][c] === m[r][c - 1]) runR++;
      else { if (runR >= 5) score += runR - 2; runR = 1; }
      if (m[c][r] === m[c - 1][r]) runC++;
      else { if (runC >= 5) score += runC - 2; runC = 1; }
    }
    if (runR >= 5) score += runR - 2;
    if (runC >= 5) score += runC - 2;
  }
  // Rule 2: 2x2 same-color blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = m[r][c];
      if (m[r][c + 1] === v && m[r + 1][c] === v && m[r + 1][c + 1] === v) score += 3;
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0;
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (m[r][c]) dark++;
  const pct = (dark * 100) / (n * n);
  score += Math.floor(Math.abs(pct - 50) / 5) * 10;
  return score;
}

/** Generates a QR code matrix for arbitrary UTF-8 text (up to ~192 bytes). */
export function generateQr(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  // Byte mode header: 4 bits mode (0100) + 8 bits length = 12 bits -> 2 bytes overhead
  const spec = SPECS.find((s) => bytes.length + 2 <= s.dataCap);
  if (!spec) {
    throw new Error('QR payload exceeds supported length');
  }

  // Build bit buffer
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, 8);
  for (const b of bytes) pushBits(b, 8);
  const maxBits = spec.dataCap * 8;
  for (let i = 0; i < 4 && bits.length < maxBits; i++) bits.push(0);
  while (bits.length % 8 !== 0) bits.push(0);
  const padBytes = [0xec, 0x11];
  for (let p = 0; bits.length < maxBits; p++) pushBits(padBytes[p % 2], 8);

  const dataCw = new Uint8Array(spec.dataCap);
  for (let i = 0; i < spec.dataCap; i++) {
    let b = 0;
    for (let k = 0; k < 8; k++) b = (b << 1) | bits[i * 8 + k];
    dataCw[i] = b;
  }

  // Split into blocks, compute RS EC, and interleave
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.blocks; b++) {
    const slice = dataCw.slice(b * spec.blockData, (b + 1) * spec.blockData);
    dataBlocks.push(slice);
    ecBlocks.push(rsEncode(slice, spec.blockEc));
  }

  const stream: number[] = [];
  for (let i = 0; i < spec.blockData; i++) {
    for (const blk of dataBlocks) stream.push(blk[i]);
  }
  for (let i = 0; i < spec.blockEc; i++) {
    for (const blk of ecBlocks) stream.push(blk[i]);
  }
  const streamBits: number[] = [];
  for (const byte of stream) {
    for (let k = 7; k >= 0; k--) streamBits.push((byte >> k) & 1);
  }
  for (let i = 0; i < spec.remainder; i++) streamBits.push(0);

  const size = spec.version * 4 + 17;
  const fixed: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));
  const base: boolean[][] = Array.from({ length: size }, () => Array(size).fill(false));

  const setFixed = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    fixed[r][c] = true;
    base[r][c] = dark;
  };

  const drawFinder = (top: number, left: number) => {
    for (let r = -1; r <= 7; r++) {
      for (let c = -1; c <= 7; c++) {
        const rr = top + r;
        const cc = left + c;
        if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
        const inOuter = r >= 0 && r <= 6 && c >= 0 && c <= 6;
        const dark = inOuter && (r === 0 || r === 6 || c === 0 || c === 6 || (r >= 2 && r <= 4 && c >= 2 && c <= 4));
        setFixed(rr, cc, dark);
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFixed(6, i, i % 2 === 0);
    setFixed(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  for (const ar of spec.align) {
    for (const ac of spec.align) {
      if (fixed[ar][ac]) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
          setFixed(ar + dr, ac + dc, dark);
        }
      }
    }
  }

  // Dark module & reserve format info areas
  setFixed(size - 8, 8, true);
  for (let i = 0; i < 9; i++) {
    if (i !== 6) {
      setFixed(8, i, false);
      setFixed(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFixed(8, size - 1 - i, false);
    if (i < 7) setFixed(size - 1 - i, 8, false);
  }

  // Version info for >= 7
  if (spec.version >= 7) {
    const vBits = versionBits(spec.version);
    for (let i = 0; i < 18; i++) {
      const dark = ((vBits >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFixed(r, c, dark);
      setFixed(c, r, dark);
    }
  }

  // Place data modules in zig-zag order
  const dataGrid = base.map((row) => [...row]);
  let bitIdx = 0;
  let up = true;
  for (let right = size - 1; right > 0; right -= 2) {
    if (right === 6) right--;
    for (let step = 0; step < size; step++) {
      const r = up ? size - 1 - step : step;
      for (const c of [right, right - 1]) {
        if (!fixed[r][c]) {
          dataGrid[r][c] = bitIdx < streamBits.length ? streamBits[bitIdx++] === 1 : false;
        }
      }
    }
    up = !up;
  }

  // Try all 8 masks and pick the lowest penalty
  let bestModules = dataGrid;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const fn = MASK_FN[mask];
    const candidate = dataGrid.map((row, r) => row.map((v, c) => (fixed[r][c] ? v : fn(r, c) ? !v : v)));
    const fmt = formatBits(spec.ecBits, mask);
    // Top-left format bits
    const tlCoords: [number, number][] = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const bit = ((fmt >> (14 - i)) & 1) === 1;
      const [r, c] = tlCoords[i];
      candidate[r][c] = bit;
      if (i < 7) candidate[size - 1 - i][8] = bit;
      else candidate[8][size - 15 + i] = bit;
    }
    const score = penaltyScore(candidate);
    if (score < bestScore) {
      bestScore = score;
      bestModules = candidate;
    }
  }

  return { version: spec.version, size, modules: bestModules };
}

/** Converts a QR matrix into a single crisp SVG path `d` string with quiet zone offset. */
export function qrSvgPath(qr: QrMatrix, quietZone = 2): string {
  const parts: string[] = [];
  for (let r = 0; r < qr.size; r++) {
    for (let c = 0; c < qr.size; c++) {
      if (qr.modules[r][c]) {
        parts.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return parts.join('');
}
