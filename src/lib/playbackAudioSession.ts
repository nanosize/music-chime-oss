export function requestPlaybackAudioSession(): void {
  const audioSession = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (!audioSession) return;
  try {
    audioSession.type = 'playback';
  } catch {
    // Continue with the browser's audio policy when this hint is unavailable.
  }
}
