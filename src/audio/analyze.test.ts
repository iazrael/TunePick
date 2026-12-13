import { describe, expect, it } from 'vitest';
import { Tracker } from '../tuner/tracker';
import { centsBetween, midiToFrequency, STRINGS } from '../tuner/notes';
import { createAnalyzer } from './analyze';

function sine(frequency: number, sampleRate: number, length: number, amplitude: number): Float32Array {
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    out[i] = amplitude * Math.sin((2 * Math.PI * frequency * i) / sampleRate);
  }
  return out;
}

function noise(length: number, amplitude: number): Float32Array {
  let state = 42;
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    state = (state * 1664525 + 1013904223) >>> 0;
    out[i] = (state / 0x80000000 - 1) * amplitude;
  }
  return out;
}

describe('createAnalyzer', () => {
  it('按采样率选择帧长，时长在 80 到 190 毫秒之间', () => {
    for (const sampleRate of [16000, 22050, 44100, 48000, 96000]) {
      const { frameSize } = createAnalyzer(sampleRate);
      expect(Number.isInteger(Math.log2(frameSize))).toBe(true);
      const durationMs = (frameSize / sampleRate) * 1000;
      expect(durationMs).toBeGreaterThanOrEqual(80);
      expect(durationMs).toBeLessThan(190);
    }
  });

  for (const sampleRate of [16000, 44100, 48000, 96000]) {
    it(`${sampleRate} Hz 采样率下识别 E2 和 E4`, () => {
      const analyzer = createAnalyzer(sampleRate);
      for (const frequency of [82.41, 329.63]) {
        const result = analyzer.analyze(sine(frequency, sampleRate, analyzer.frameSize, 0.1));
        expect(result.frequency).not.toBeNull();
        expect(Math.abs(1200 * Math.log2(result.frequency! / frequency))).toBeLessThan(1);
        expect(result.raw!.frequency).toBe(result.frequency);
        expect(result.rms).toBeCloseTo(0.1 / Math.SQRT2, 3);
      }
    });
  }

  it('音量低于门限时没有频率，也不做基频检测，但仍然给出音量', () => {
    const analyzer = createAnalyzer(48000);
    const result = analyzer.analyze(sine(110, 48000, analyzer.frameSize, 0.001));
    expect(result.frequency).toBeNull();
    expect(result.raw).toBeNull();
    expect(result.rms).toBeCloseTo(0.001 / Math.SQRT2, 5);
  });

  it('噪声没有可信频率，但保留没过清晰度门限的原始结果', () => {
    const analyzer = createAnalyzer(48000);
    const result = analyzer.analyze(noise(analyzer.frameSize, 0.3));
    expect(result.frequency).toBeNull();
    expect(result.raw).not.toBeNull();
    expect(result.raw!.clarity).toBeLessThan(0.9);
  });
});

/** 单次拨弦的连续快照。帧间真实重叠，保留起音、衰减和分音相位。 */
function plucked(sampleRate: number, frequency: number, levels: number[], mode: 'auto' | number) {
  const analyzer = createAnalyzer(sampleRate);
  const tracker = new Tracker();
  tracker.setMode(mode);
  return Array.from({ length: 12 }, (_, i) => {
    const time = (i + 3) / 30;
    const frame = Float32Array.from({ length: analyzer.frameSize }, (_, k) => {
      const t = time + (k - analyzer.frameSize) / sampleRate;
      const phase = 2 * Math.PI * frequency * t;
      const sum = levels.reduce((v, level, j) => v + level * Math.sin(phase * (j + 1) + j), 0);
      return sum * 0.15 * Math.min(t / 0.006, 1) * Math.exp(-1.3 * t);
    });
    const analysis = analyzer.analyze(frame);
    return { analysis, reading: tracker.update(analysis.frequency, time * 1000) };
  });
}

describe('实际分析链：谐波证据、选弦和亮绿', () => {
  const e2 = midiToFrequency(40, 440);
  for (const rate of [44100, 48000]) {
    it(`${rate} Hz：弱基频下的二、三倍频不再误判为 D3 / B3`, () => {
      for (const levels of [[0.15, 1, 0.1, 0.5, 0.05], [0.15, 0.1, 1, 0.05, 0.02, 0.2]]) {
        for (const mode of ['auto', 0] as const) {
          const frames = plucked(rate, e2, levels, mode);
          for (const { analysis, reading } of frames.slice(2)) {
            expect(analysis.raw?.decision).toBe('harmonic');
            expect(Math.abs(centsBetween(analysis.frequency!, e2))).toBeLessThan(1);
            expect(reading).toMatchObject({ stringIndex: 0, held: false, inTune: true });
          }
        }
      }
    });

    it(`${rate} Hz：纯音六弦按原频率归弦，真 B3 不能除以三`, () => {
      STRINGS.forEach((string, index) => {
        const frames = plucked(rate, midiToFrequency(string.midi, 440), [1], 'auto');
        expect(frames.at(-1)!.reading).toMatchObject({ stringIndex: index, inTune: true });
      });
    });

    it(`${rate} Hz：锁 6 弦却拨 B3 / E3，或只有整数倍频，不猜低音也不给方向`, () => {
      for (const [frequency, levels] of [
        [midiToFrequency(59, 440), [1]], [2 * e2, [1]], [e2, [0, 1, 0, 0.5]], [e2, [0, 0, 1]],
      ] as const) {
        const frames = plucked(rate, frequency, [...levels], 0);
        for (const { analysis, reading } of frames.slice(2)) {
          expect(analysis.frequency).toBeGreaterThan(160);
          expect(reading).toMatchObject({ stringIndex: 0, guidance: 'check-string', inTune: false });
        }
      }
    });

    it(`${rate} Hz：有长周期竞争但只有一条额外谱线时不猜`, () => {
      for (const { analysis, reading } of plucked(rate, e2, [0.12, 0, 1], 'auto')) {
        expect(analysis.reason).toBe('ambiguous');
        expect(analysis.raw!.candidates!.length).toBeGreaterThan(1);
        expect(analysis.frequency).toBeNull();
        expect(reading).toBeNull();
      }
    });
  }
});
