import { estimateBatch, estimateDelay, probeTimes, sweep } from './acoustic';
import { audioTimeForPerformance } from './outputClock';

export function playProbe(context: AudioContext, start: number, child: boolean, slot?: number) {
  const samples = sweep(context.sampleRate, child, slot);
  const buffer = context.createBuffer(1, samples.length, context.sampleRate);
  buffer.getChannelData(0).set(samples.map(x => x * (child ? 0.22 : 0.09)));
  const sources: AudioBufferSourceNode[] = [];
  const play = (when: number) => {
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(context.destination);
    sources.push(source);
    source.start(when);
  };
  // Warm the output clock before sampling it, particularly on the first play after resume.
  play(context.currentTime);
  const timer = window.setTimeout(() => {
    const anchor = audioTimeForPerformance(context, start);
    if (context.state !== 'running' || anchor <= context.currentTime) return;
    for (const ms of probeTimes(child && slot === undefined)) play(anchor + ms / 1000);
  }, 300);
  return () => {
    clearTimeout(timer);
    for (const source of sources) {
      source.stop();
      source.disconnect();
    }
  };
}

export async function openMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) throw Error('マイクが使えるブラウザでHTTPSから開いてください。');
  return navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  }).catch(() => { throw Error('マイクを使用できません。ブラウザのマイク権限を確認してください。'); });
}

export async function measure(context: AudioContext, stream: MediaStream, signal: AbortSignal, count: number,
  send: (start: number) => boolean) {
  let input: MediaStreamAudioSourceNode | undefined;
  let recorder: ScriptProcessorNode | undefined;
  let stop: (() => void) | undefined;
  const samples = new Float32Array(Math.ceil(context.sampleRate * 6.5));
  let countSamples = 0;
  try {
    if (signal.aborted || context.state !== 'running') throw Error('測定を中止しました。');
    input = context.createMediaStreamSource(stream);
    // ScriptProcessor also works on older iPads. Its output stays silent.
    recorder = context.createScriptProcessor(2048, 1, 1);
    recorder.onaudioprocess = event => {
      const chunk = event.inputBuffer.getChannelData(0).subarray(0, samples.length - countSamples);
      samples.set(chunk, countSamples);
      countSamples += chunk.length;
    };
    input.connect(recorder);
    recorder.connect(context.destination);
    const start = performance.now() + 1400;
    if (!send(start)) throw Error('接続と再生状態を確認してください。');
    stop = playProbe(context, start, false, count > 1 ? 0 : undefined);
    await new Promise<void>(resolve => {
      const finish = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = window.setTimeout(finish, 6300);
      signal.addEventListener('abort', finish);
    });
  } finally {
    input?.disconnect();
    if (recorder) {
      recorder.onaudioprocess = null;
      recorder.disconnect();
    }
    stop?.();
  }
  if (signal.aborted) throw Error('測定を中止しました。');
  const data = samples.subarray(0, countSamples);
  return count > 1 ? estimateBatch(data, context.sampleRate, count) : [estimateDelay(data, context.sampleRate)];
}
