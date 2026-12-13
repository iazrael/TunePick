/**
 * 基频检测：McLeod Pitch Method（MPM）。
 * 原理见 docs/架构算法/音高检测.md。
 */

export interface PeriodCandidate {
  frequency: number;
  clarity: number;
  /** 首选峰的几倍周期；1 为 MPM 原选的短周期。 */
  multiple: number;
  /** 仅竞争峰需要额外计算：前五个分音相对整帧的幅度。 */
  partials?: number[];
}

export interface PitchResult {
  /** 基频（Hz）。 */
  frequency: number;
  /** 清晰度，0 到 1。越接近 1 说明信号越像一个稳定的单音。 */
  clarity: number;
  /** 诊断用，不把候选峰、谐波或目标弦直接视作可信基频。 */
  decision?: 'direct' | 'harmonic' | 'ambiguous';
  candidates?: PeriodCandidate[];
}

export interface PitchDetectorOptions {
  sampleRate: number;
  minFrequency?: number;
  maxFrequency?: number;
}

export interface PitchDetector {
  /** 样本长度至少要覆盖最低频率的两个周期。检测不到返回 null。 */
  detect(samples: Float32Array): PitchResult | null;
}

/** 候选峰达到最高峰的这个比例就采用。取最靠前的一个，避免把两倍周期当成基频。 */
const PEAK_RATIO = 0.9;

// 周期更长时也会有高峰。只在短周期解释不了的分音上查证，避免把真 B3 强行除以 3。
const REVIEW_GAIN = 0.002;
const RESOLVE_GAIN = 0.012;
const PARTIAL_FLOOR = 0.05;
const PERIOD_TOLERANCE = 0.02;
const MAX_PERIOD_MULTIPLE = 4;

/** Hann 加窗后用 Goertzel 只测一个频点，幅度相对整帧等效正弦峰值。 */
function partialLevel(samples: Float32Array, window: Float32Array, omega: number, scale: number): number {
  const coefficient = 2 * Math.cos(omega);
  let prev = 0;
  let prev2 = 0;
  for (let i = 0; i < samples.length; i++) {
    const next = samples[i] * window[i] + coefficient * prev - prev2;
    prev2 = prev;
    prev = next;
  }
  return Math.sqrt(Math.max(0, prev * prev + prev2 * prev2 - coefficient * prev * prev2)) / scale;
}

export function createPitchDetector(options: PitchDetectorOptions): PitchDetector {
  const { sampleRate, minFrequency = 60, maxFrequency = 1000 } = options;
  let nsdf = new Float32Array(0);
  let window = new Float32Array(0);

  function detect(samples: Float32Array): PitchResult | null {
    const size = samples.length;
    const maxLag = Math.min(Math.floor(sampleRate / minFrequency), Math.floor(size / 2));
    if (nsdf.length !== maxLag + 1) nsdf = new Float32Array(maxLag + 1);

    // 归一化平方差函数 nsdf(lag) = 2·r(lag) / m(lag)
    // r 是自相关，m 是两段信号的能量和；m 可以逐步递推，不用每次重算。
    let energy = 0;
    for (let i = 0; i < size; i++) energy += samples[i] * samples[i];
    if (energy === 0) return null;

    let m = 2 * energy;
    for (let lag = 0; lag <= maxLag; lag++) {
      let r = 0;
      for (let i = 0, end = size - lag; i < end; i++) r += samples[i] * samples[i + lag];
      nsdf[lag] = m > 0 ? (2 * r) / m : 0;
      const head = samples[lag];
      const tail = samples[size - 1 - lag];
      m -= head * head + tail * tail;
    }

    // 跳过 lag = 0 附近的第一个正区间，然后在后面每个正区间里各取一个最高点。
    let lag = 0;
    while (lag <= maxLag && nsdf[lag] > 0) lag++;

    let highest = 0;
    const peaks: number[] = [];
    while (lag < maxLag) {
      while (lag < maxLag && nsdf[lag] <= 0) lag++;
      let peak = -1;
      while (lag < maxLag && nsdf[lag] > 0) {
        const isLocalMax = nsdf[lag] > nsdf[lag - 1] && nsdf[lag] >= nsdf[lag + 1];
        if (isLocalMax && (peak < 0 || nsdf[lag] > nsdf[peak])) peak = lag;
        lag++;
      }
      if (peak > 0) {
        peaks.push(peak);
        if (nsdf[peak] > highest) highest = nsdf[peak];
      }
    }
    if (peaks.length === 0) return null;

    const threshold = highest * PEAK_RATIO;
    const chosen = peaks.find((peak) => nsdf[peak] >= threshold)!;

    // 抛物线插值后再比较峰高，避免把采样点取整产生的小差异当成基频证据。
    function refine(peak: number, multiple: number): PeriodCandidate {
      const before = nsdf[peak - 1];
      const at = nsdf[peak];
      const after = nsdf[peak + 1];
      const curve = before - 2 * at + after;
      const shift = curve === 0 ? 0 : (0.5 * (before - after)) / curve;
      return {
        frequency: sampleRate / (peak + shift),
        clarity: Math.min(1, at - 0.25 * (before - after) * shift),
        multiple,
      };
    }

    const first = refine(chosen, 1);
    if (first.frequency > maxFrequency) return null;
    const candidates = [first];
    let winner = first;
    let ambiguous = false;
    for (let multiple = 2; multiple <= MAX_PERIOD_MULTIPLE; multiple++) {
      // 必须真的有长周期峰；只看每一倍周期附近的首个强峰，限制每帧的额外计算。
      const expected = (sampleRate / first.frequency) * multiple;
      const peak = peaks.find((p) => Math.abs(p - expected) <= expected * PERIOD_TOLERANCE && nsdf[p] >= threshold);
      if (peak === undefined) continue;
      const longer = refine(peak, multiple);
      candidates.push(longer);
      const gain = longer.clarity - first.clarity;
      if (gain < REVIEW_GAIN) continue;
      if (window.length !== size) {
        window = Float32Array.from(samples, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / size));
      }
      // Hann 窗的权重和为 size/2：同幅正弦的频点幅度约为整帧等效峰值 × size/4。
      const scale = Math.sqrt((energy * size) / 8);
      const omega = (2 * Math.PI * longer.frequency) / sampleRate;
      const levels = Array.from({ length: 5 }, (_, i) => partialLevel(samples, window, omega * (i + 1), scale));
      longer.partials = levels;
      // 例：3f 很强时，3f、6f 无法区分 f 和 3f。另需 f 和一条非 3 的倍数的谱线。
      const independent = levels.filter((a, i) => (i + 1) % multiple !== 0 && a >= PARTIAL_FLOOR);
      if (gain >= RESOLVE_GAIN && levels[0] >= PARTIAL_FLOOR && independent.length >= 2) {
        if (longer.clarity > winner.clarity) winner = longer;
      } else if (independent.length > 0 || gain >= RESOLVE_GAIN) {
        ambiguous = true;
      }
    }
    const decision = winner !== first ? 'harmonic' : ambiguous ? 'ambiguous' : 'direct';
    return { frequency: winner.frequency, clarity: winner.clarity, decision, candidates };
  }

  return { detect };
}

/** 降采样：每 factor 个样本取平均，写入 out。out 的长度决定输出多少个样本。 */
export function decimate(input: Float32Array, factor: number, out: Float32Array): Float32Array {
  for (let i = 0; i < out.length; i++) {
    let sum = 0;
    for (let j = 0; j < factor; j++) sum += input[i * factor + j];
    out[i] = sum / factor;
  }
  return out;
}

/** 均方根，用来判断音量。 */
export function rms(samples: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return samples.length === 0 ? 0 : Math.sqrt(sum / samples.length);
}
