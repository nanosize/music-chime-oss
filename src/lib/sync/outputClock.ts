// WebKit can keep returning the last output timestamp from before suspension
// until the first audio quantum after resume. Do not extrapolate across that gap.
export function outputClock(context: AudioContext) {
  const stamp = context.getOutputTimestamp?.();
  const now = performance.now();
  const audio = stamp?.contextTime;
  const wall = stamp?.performanceTime;
  const latency = (context.baseLatency || 0) + (context.outputLatency || 0);
  const estimatedOutput = context.currentTime - latency;
  // iPadOS 15.8.5 can return a fresh performanceTime paired with an audio
  // timestamp roughly currentTime / sampleRate. Compare both clocks at now
  // before trusting the pair, including when scheduling a future chime.
  if (typeof audio === 'number' && Number.isFinite(audio) && audio > 0
    && typeof wall === 'number' && wall > 0 && Math.abs(now - wall) <= 100
    && Math.abs(audio + (now - wall) / 1000 - estimatedOutput) <= 0.1) {
    return { contextTime: audio, performanceTime: wall };
  }
  return { contextTime: estimatedOutput, performanceTime: now };
}

export function audioTimeForPerformance(context: AudioContext, targetMs: number) {
  const stamp = outputClock(context);
  return stamp.contextTime + (targetMs - stamp.performanceTime) / 1000;
}
