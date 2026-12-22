/** Iterative radix-2 complex FFT with precomputed bit reversal and twiddles. */

export class FFT {
  readonly n: number;
  private readonly rev: Uint32Array;
  private readonly cosTable: Float64Array;
  private readonly sinTable: Float64Array;

  constructor(n: number) {
    if (n < 2 || (n & (n - 1)) !== 0) throw new Error("FFT size must be a power of two");
    this.n = n;
    const rev = new Uint32Array(n);
    for (let i = 1, j = 0; i < n; i += 1) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      rev[i] = j;
    }
    this.rev = rev;
    const half = n >> 1;
    const cosTable = new Float64Array(half);
    const sinTable = new Float64Array(half);
    for (let k = 0; k < half; k += 1) {
      const angle = (2 * Math.PI * k) / n;
      cosTable[k] = Math.cos(angle);
      sinTable[k] = Math.sin(angle);
    }
    this.cosTable = cosTable;
    this.sinTable = sinTable;
  }

  /** In-place forward FFT (negative sign convention). */
  transform(re: Float64Array, im: Float64Array): void {
    const n = this.n;
    const rev = this.rev;
    for (let i = 0; i < n; i += 1) {
      const j = rev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    const cosTable = this.cosTable;
    const sinTable = this.sinTable;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let j = 0; j < half; j += 1) {
          const k = j * step;
          const c = cosTable[k];
          const s = sinTable[k];
          const i1 = start + j;
          const i2 = i1 + half;
          const re2 = re[i2];
          const im2 = im[i2];
          const tre = re2 * c + im2 * s;
          const tim = im2 * c - re2 * s;
          const re1 = re[i1];
          const im1 = im[i1];
          re[i1] = re1 + tre;
          im[i1] = im1 + tim;
          re[i2] = re1 - tre;
          im[i2] = im1 - tim;
        }
      }
    }
  }
}

export function nextPowerOfTwo(value: number): number {
  let n = 1;
  while (n < value) n <<= 1;
  return n;
}