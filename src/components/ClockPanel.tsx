import type { ReactNode } from 'react';
import { useLayoutEffect, useRef } from 'react';
import { Icon } from './Icon';

const layoutEase = 'cubic-bezier(.45, .02, .20, 1)';

interface ClockPanelProps {
  dateLabel: string;
  timeLabel: string;
  secondsLabel: string;
  remainingRatio: number | null;
  countdownMode: boolean;
  currentLabel: string;
  modeHint: string;
  timeAriaLabel: string;
  nextTitle: string;
  nextLabel: string;
  showNextLabel: boolean;
  showNextAction: boolean;
  nextActionLabel: string;
  audioReady: boolean;
  audioNeedsResume: boolean;
  hasEnabledAudio: boolean;
  online: boolean;
  speakerVisible: boolean;
  onToggleCountdown: () => void;
  onAddTime: () => void;
  onOpenSettings: () => void;
  onSecretTap: () => void;
  onToggleAudio: () => void;
  onToggleFullscreen: () => void;
  fullscreenActive: boolean;
  fullscreenFallback: boolean;
  showFullscreenButton: boolean;
  notice: ReactNode;
}

export function ClockPanel({
  dateLabel,
  timeLabel,
  secondsLabel,
  remainingRatio,
  countdownMode,
  currentLabel,
  modeHint,
  timeAriaLabel,
  nextTitle,
  nextLabel,
  showNextLabel,
  showNextAction,
  nextActionLabel,
  audioReady,
  audioNeedsResume,
  hasEnabledAudio,
  online,
  speakerVisible,
  onToggleCountdown,
  onAddTime,
  onOpenSettings,
  onSecretTap,
  onToggleAudio,
  onToggleFullscreen,
  fullscreenActive,
  fullscreenFallback,
  showFullscreenButton,
  notice,
}: ClockPanelProps) {
  const fullscreenLabel = fullscreenFallback ? '拡大表示を解除' : '全画面を解除';
  const showCountdownRing = countdownMode;
  const showStartOverlay = showCountdownRing && !hasEnabledAudio;
  const showAudioIcon = showCountdownRing && !showStartOverlay;
  const previousStartOverlay = useRef(false);
  const countdownRevealRef = useRef<HTMLSpanElement>(null);
  const audioToggleRef = useRef<HTMLButtonElement>(null);
  const clockPanelRef = useRef<HTMLElement>(null);
  const countdownStageRef = useRef<HTMLDivElement>(null);
  const countdownFaceRef = useRef<HTMLDivElement>(null);
  const clockDateRef = useRef<HTMLDivElement>(null);
  const clockDisplayRef = useRef<HTMLButtonElement>(null);
  const clockHintRef = useRef<HTMLDivElement>(null);
  const nextChimeRef = useRef<HTMLDivElement>(null);
  const topbarRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const panel = clockPanelRef.current;
    const stage = showCountdownRing ? countdownStageRef.current : null;
    if (!panel || (!stage && CSS.supports('font-size', '1cqw'))) return;

    const placeControls = () => {
      const panelWidth = panel.clientWidth;
      if (!stage) {
        panel.style.setProperty('--clock-unit', `${panelWidth / 100}px`);
        return;
      }
      panel.classList.toggle('clock-panel-narrow', panelWidth <= 665);
      panel.classList.toggle('clock-panel-wide', panelWidth >= 900);
      const diameter = stage.clientWidth;
      const sideSpace = (panelWidth - diameter) / 2;
      // Keep at least 16px at the panel edge and the button near the ring.
      const shift = Math.min(56, Math.max(0, sideSpace - 16));
      stage.style.setProperty('--countdown-controls-offset', `${-shift}px`);
      stage.style.setProperty('--countdown-unit', `${diameter / 100}px`);
    };
    placeControls();
    if (typeof ResizeObserver !== 'function') {
      window.addEventListener('resize', placeControls);
      return () => window.removeEventListener('resize', placeControls);
    }
    const observer = new ResizeObserver(placeControls);
    observer.observe(panel);
    if (stage) observer.observe(stage);
    return () => observer.disconnect();
  }, [showCountdownRing]);

  useLayoutEffect(() => {
    const justEnabled = previousStartOverlay.current && showAudioIcon;
    previousStartOverlay.current = showStartOverlay;
    const reveal = countdownRevealRef.current;
    const toggle = audioToggleRef.current;
    if (!justEnabled || !reveal || !toggle || typeof reveal.animate !== 'function'
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    if (countdownFaceRef.current?.getAnimations?.().some((animation) => animation.playState !== 'finished')) return;

    const from = reveal.getBoundingClientRect();
    const to = toggle.getBoundingClientRect();
    if (!from.width || !from.height) return;
    const x = to.left + to.width / 2 - (from.left + from.width / 2);
    const y = to.top + to.height / 2 - (from.top + from.height / 2);
    const destination = `translate(${x}px, ${y}px) scale(${to.width / from.width})`;
    const timing = { duration: 440, easing: layoutEase };
    const circle = reveal.animate([
      { transform: 'none', opacity: 1 },
      { transform: destination, opacity: 1 },
    ], timing);
    const icon = toggle.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 100, delay: 340, fill: 'backwards' });
    const finish = reveal.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, delay: 340 });
    return () => {
      circle.cancel();
      icon.cancel();
      finish.cancel();
    };
  }, [showAudioIcon, showStartOverlay]);
  const displayedNextLabel = nextLabel;
  const audioPlaying = audioReady && !audioNeedsResume;
  const audioLabel = audioNeedsResume ? 'チャイムの音を再開' : audioPlaying ? 'チャイムを一時停止' : showStartOverlay ? 'チャイムの音をオンにする' : 'チャイムを有効にする';
  const audioToggle = (
    <button type="button" ref={audioToggleRef}
      className={`master-button${audioPlaying ? ' enabled' : ''}${showStartOverlay ? ' countdown-start' : ''}${showAudioIcon ? ' countdown-audio-icon' : ''}`}
      id="masterToggle" aria-pressed={audioPlaying} aria-label={audioLabel}
      aria-describedby={showStartOverlay ? 'countdownStartHint' : undefined}
      title={showAudioIcon ? audioLabel : undefined} onClick={onToggleAudio}>
      <Icon name={showStartOverlay || audioNeedsResume ? 'volume' : audioPlaying ? 'pause' : 'play'} />
      {!showAudioIcon && <span id="masterButtonText">{audioLabel}</span>}
      {showStartOverlay && <span className="countdown-start-hint" id="countdownStartHint">設定した時刻にチャイムが鳴ります</span>}
    </button>
  );
  const nextChimeInfo = (
    <div ref={nextChimeRef} className="clock-bottom" aria-label="次のチャイム">
      <div className="next-copy">
        <span>次のチャイム</span>
        <div className="next-main">
          <strong id="nextChime">{nextTitle}</strong>
          <span className="next-label" id="nextLabel" hidden={!showNextLabel} title={displayedNextLabel}>{displayedNextLabel}</span>
        </div>

      </div>
    </div>
  );
  return (
    <>
      <header ref={topbarRef} className="topbar">
        <h1 className="site-brand">
          <button type="button" className="brand-mark" aria-label="音楽チャイム" onClick={onSecretTap}>
            <Icon name="clock" />
            <span className="brand-copy">音楽チャイム</span>
          </button>
        </h1>
        <div className="topbar-actions">
          <button type="button" className="toolbar-button" id="scheduleOpen" onClick={onOpenSettings} aria-label="チャイム設定" aria-haspopup="dialog" aria-controls="scheduleDialog">
            <Icon name="settings" />
            <span>チャイム設定</span>
          </button>
          {showFullscreenButton && (
            <button type="button" className="toolbar-button" id="fullscreenToggle" onClick={onToggleFullscreen} aria-label={fullscreenActive ? fullscreenLabel : '全画面表示'}>
              <Icon name={fullscreenActive ? 'minimize' : 'maximize'} />
              <span id="fullscreenButtonText">{fullscreenActive ? fullscreenLabel : '全画面表示'}</span>
            </button>
          )}
        </div>
      </header>
      {notice}
      {!online && <p className="offline-notice" role="status">
        オフライン中です。{speakerVisible && 'スピーカー連携は利用できません。'}
      </p>}

      <main className="workspace" aria-label="音楽チャイム">
        <section ref={clockPanelRef} className={`clock-panel${showCountdownRing ? ' has-countdown-ring' : ''}`} aria-label="現在時刻とチャイムの状態">
          <div className="clock-center">
            {!showCountdownRing && <div ref={clockDateRef} className="date-line" id="clockDate">{dateLabel}</div>}
            <div ref={countdownStageRef} className={showCountdownRing ? 'countdown-stage' : 'clock-display-wrap'}>
              <div className={showCountdownRing ? 'countdown-face' : 'clock-display-wrap'} ref={countdownFaceRef}>
                <button type="button" ref={clockDisplayRef}
                  className={`time-line${showCountdownRing ? ' countdown-ring' : ''}`}
                  id="clockDisplay" aria-live="off" aria-label={timeAriaLabel}
                  inert={showStartOverlay || showNextAction}
                  aria-describedby={showCountdownRing ? (currentLabel ? 'currentChimeLabel clockDate' : 'clockDate') : undefined}
                  onClick={onToggleCountdown}>
                  {showCountdownRing && (
                    <>
                      <svg className="countdown-track" viewBox="0 0 100 100" aria-hidden="true">
                        <circle cx="50" cy="50" r="48" />
                        {remainingRatio !== null && <circle className="countdown-arc" cx="50" cy="50" r="48" pathLength="1"
                          strokeDasharray={`${remainingRatio} 1`} strokeLinecap={remainingRatio < 0.035 ? 'butt' : 'round'} />}
                      </svg>
                      <span className="countdown-heading">
                        {currentLabel && <span className="next-label" id="currentChimeLabel" title={currentLabel}>{currentLabel}</span>}
                        <span className="date-line" id="clockDate">{dateLabel}</span>
                      </span>
                    </>
                  )}
                  <span className="clock-digits">
                    <span className={`time-main${remainingRatio !== null && timeLabel.length > 5 ? ' has-hours' : ''}`} id="clockTime">{timeLabel}</span>
                    {secondsLabel && <span className="time-seconds" id="clockSeconds">{secondsLabel}</span>}
                  </span>
                </button>
                {showStartOverlay && audioToggle}
                {showCountdownRing && <span ref={countdownRevealRef} className="countdown-reveal" aria-hidden="true" />}
              </div>
              {showCountdownRing && <>
                {!showStartOverlay && audioToggle}
                {nextChimeInfo}
              </>}
            </div>
            {!showCountdownRing && !showNextAction && <div ref={clockHintRef} className="clock-mode-hint" id="clockModeHint">{modeHint}</div>}
            {!showCountdownRing && (showNextAction ?
              <button className="master-button" id="nextAction" onClick={onAddTime}>
                <Icon name="plus" />{nextActionLabel}
              </button> : <>{nextChimeInfo}{audioToggle}</>)}
          </div>
        </section>
      </main>

    </>
  );
}
