// Uneven spacing prevents a missing tone from shifting the whole sequence by one beat.
const beats = [0, 820, 1870, 2780, 3900];
const stagger = 180;
const duration = 0.05;

// Slot 0 is the host. Separate 300 Hz sweeps by 600 Hz for up to ten children.
const center = (slot: number) => 900 + slot * 600;
const phase = (t: number) => 3000 * t * t - 150 * t;

export function sweep(rate: number, child: boolean, slot?: number) {
  const samples = new Float32Array(Math.round(rate * duration));
  const base = child ? 3200 : 1200;
  for (let i = 0; i < samples.length; i++) {
    const t = i / rate;
    samples[i] = Math.sin(Math.PI * t / duration) * Math.sin(2 * Math.PI * (slot === undefined ? base * t + 10000 * t * t : center(slot) * t + phase(t)));
  }
  return samples;
}

export function probeTimes(child: boolean) {
  return beats.map(ms => ms + (child ? stagger : 0));
}

function peaks(data: Float32Array, rate: number, child: boolean) {
  const template = sweep(rate, child);
  const power = template.reduce((v, x) => v + x*x, 0);
  const found: { ms: number; score: number }[] = [];
  let energy = 0;
  for (let i = 0; i < template.length; i++) energy += data[i] ** 2;
  for (let i = 0; i + template.length < data.length; i++) {
    if (energy > 1e-9 * template.length) {
      let dot = 0;
      for (let j = 0; j < template.length; j++) dot += data[i+j] * template[j];
      const score = Math.abs(dot) / Math.sqrt(energy * power);
      if (score > 0.24) {
        const ms = i * 1000 / rate;
        const last = found[found.length - 1];
        if (!last || ms - last.ms > 70) found.push({ ms, score });
        else if (score > last.score) Object.assign(last, { ms, score });
      }
    }
    energy += data[i + template.length] ** 2 - data[i] ** 2;
  }
  return found;
}

function median(values: number[]) {
  const sorted = [...values].sort((a,b) => a-b);
  const i = Math.floor(sorted.length / 2);
  return (sorted[i] + sorted[sorted.length - i - 1]) / 2;
}

// Both probes bypass manual delay. Return an absolute replacement, never an increment.
export function estimateDelay(input: Float32Array, sampleRate: number): number | null {
  const step = Math.max(1, Math.floor(sampleRate / 11000));
  const rate = sampleRate / step;
  const data = new Float32Array(Math.floor(input.length / step));
  for (let i = 0; i < data.length; i++) data[i] = input[i * step];
  const host = peaks(data, rate, false);
  const child = peaks(data, rate, true);
  const delay = compare(host, child, stagger);
  if (delay !== null) return delay;
  // Loud off-band audio and speaker phase response can swamp the real-only
  // matcher. Retry on the same samples using quadrature correlation in the
  // two individual sweep bands, still requiring four consistent beats.
  return compare(bandPeaks(input, sampleRate, 'host'), bandPeaks(input, sampleRate, 'child'), stagger);
}

type Peak = { ms: number; score: number };

function compare(host: Peak[], child: Peak[], separation: number) {
  const offsets = (list: typeof host) => list.flatMap(p => beats.map(b => p.ms - b))
    .filter(start => start > 0 && beats.filter(b => list.some(p => Math.abs(p.ms - start - b) < 12)).length >= 4);
  const a = offsets(host);
  const b = offsets(child);
  if (!a.length || !b.length || Math.max(...a)-Math.min(...a) > 12 || Math.max(...b)-Math.min(...b) > 12) return null;
  const start = median(a);
  const end = median(b);
  const differences: number[] = [];
  for (const beat of beats) {
    const left = host.find(p => Math.abs(p.ms - start - beat) < 12);
    const right = child.find(p => Math.abs(p.ms - end - beat) < 12);
    if (left && right) differences.push(left.ms - right.ms + separation);
  }
  if (differences.length < 4) return null;
  const delay = median(differences);
  if (Math.abs(delay) > 500 || differences.filter(d => Math.abs(d-delay) < 4).length < 4) return null;
  return Math.round(delay) || 0;
}

// Mix one band down to complex baseband before correlation. Normalizing against
// this band alone lets a quiet speaker be heard alongside a much louder one.
function bandPeaks(input: Float32Array, rate: number, slot: number | 'host' | 'child'): Peak[] {
  const individual = typeof slot !== 'number';
  const hz = slot === 'host' ? 1700 : slot === 'child' ? 3700 : center(slot);
  const hop = Math.round(rate / (individual ? 4000 : 2000));
  const radius = (individual ? 6 : 8) * hop;
  const length = Math.floor(input.length / hop);
  const re = new Float32Array(length);
  const im = new Float32Array(length);
  const cos = new Float32Array(radius * 2);
  const sin = new Float32Array(radius * 2);
  for (let j = -radius; j < radius; j++) {
    const angle = 2 * Math.PI * hz * j / rate;
    const window = (1 + Math.cos(Math.PI * j / radius)) / (2 * radius);
    cos[j + radius] = window * Math.cos(angle);
    sin[j + radius] = window * Math.sin(angle);
  }
  for (let i = 8; i < length - 8; i++) {
    let a = 0, b = 0;
    for (let j = 0; j < cos.length; j++) {
      const v = input[i * hop - radius + j];
      a += v * cos[j];
      b -= v * sin[j];
    }
    const angle = 2 * Math.PI * hz * i * hop / rate;
    re[i] = a * Math.cos(angle) + b * Math.sin(angle);
    im[i] = b * Math.cos(angle) - a * Math.sin(angle);
  }
  const size = Math.round(duration * rate / hop);
  const template = Array.from({ length: size }, (_, j) => {
    const t = j * hop / rate;
    const w = Math.sin(Math.PI * t / duration);
    const angle = 2 * Math.PI * (individual ? 10000 * t * t - 500 * t : phase(t));
    return [w * Math.cos(angle), w * Math.sin(angle)];
  });
  const found: Peak[] = [];
  for (let i = 0; i + size <= length; i++) {
    let a = 0, b = 0, power = 0;
    for (let j = 0; j < size; j++) {
      const x = re[i + j], y = im[i + j];
      a += x * template[j][0] + y * template[j][1];
      b += y * template[j][0] - x * template[j][1];
      power += x*x + y*y;
    }
    if (power < size * 1e-9) continue;
    const score = Math.sqrt((a*a + b*b) / (power * size / 2));
    if (score < 0.62) continue;
    const ms = i * hop * 1000 / rate;
    const last = found[found.length - 1];
    if (!last || ms - last.ms > 70) found.push({ ms, score });
    else if (score > last.score) Object.assign(last, { ms, score });
  }
  return found;
}

export function estimateBatch(input: Float32Array, rate: number, count: number) {
  const host = bandPeaks(input, rate, 0);
  return Array.from({ length: count }, (_, i) =>
    center(i + 1) + 150 >= rate / 2 ? null : compare(host, bandPeaks(input, rate, i + 1), 0));
}
