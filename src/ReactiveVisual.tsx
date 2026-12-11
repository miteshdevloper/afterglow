import { memo, useEffect, useRef } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { AudioWaveform, Disc3, Maximize2, Music2 } from 'lucide-react';

export type VisualMode = 'wave' | 'art';

type AnalyserRef = { current: AnalyserNode | null };

type Props = {
  thumbnail?: string;
  title: string;
  playing: boolean;
  mode: VisualMode;
  onModeChange: (mode: VisualMode) => void;
  onMaximize?: () => void;
  className?: string;
  analyser?: AnalyserRef;
  intensity?: number;
};

const BARS = 34;

/**
 * A frequency-driven soundwave. Heights are sampled from the live analyser on
 * a log scale so bass, vocals and cymbals each own visible bars instead of the
 * whole shape pumping as one blob.
 */
function Soundwave({ analyser, intensity, playing }: { analyser?: AnalyserRef; intensity: number; playing: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const bars = [...element.children] as HTMLElement[];
    const levels = new Float32Array(BARS);
    let bins: Uint8Array<ArrayBuffer> | null = null;
    let frame = 0;
    let last = 0;

    if (reduced || !playing) {
      bars.forEach((bar, index) => {
        const idle = .18 + .06 * Math.sin(index * .9);
        bar.style.setProperty('--h', idle.toFixed(3));
      });
      return;
    }

    const step = (now: number) => {
      frame = requestAnimationFrame(step);
      if (document.hidden || !element.getClientRects().length) return;
      if (now - last < 40) return;
      last = now;
      const node = analyser?.current;
      if (node && (!bins || bins.length !== node.frequencyBinCount)) {
        bins = new Uint8Array(node.frequencyBinCount);
      }
      if (node && bins) node.getByteFrequencyData(bins);
      // Spread bands logarithmically across the available analyser bins.
      const low = 1;
      const high = Math.max(8, Math.floor((node?.frequencyBinCount ?? 128) * .85));
      const ratio = high / low;
      for (let index = 0; index < BARS; index++) {
        const from = Math.floor(low * Math.pow(ratio, index / BARS));
        const to = Math.max(from + 1, Math.floor(low * Math.pow(ratio, (index + 1) / BARS)));
        let total = 0;
        if (bins) for (let bin = from; bin < to; bin++) total += bins[bin] ?? 0;
        // Avoid clipping a compressed master to a solid wall of full-height
        // bars. The envelope gives the display a gently tapered silhouette.
        const envelope = .55 + .45 * Math.sin(Math.PI * (index + .5) / BARS);
        const energy = total / (to - from) / 255;
        const target = bins && node
          ? Math.min(.88, Math.pow(energy, 2.2) * .85 * intensity * envelope)
          : 0;
        const level = levels[index];
        levels[index] += (target - level) * (target > level ? .5 : .16);
        bars[index].style.setProperty('--h', (.06 + levels[index] * .94).toFixed(3));
      }
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [analyser, intensity, playing, reduced]);

  return (
    <div ref={host} className="visual-wave" aria-hidden="true">
      {Array.from({ length: BARS }, (_, index) => <i key={index} />)}
    </div>
  );
}

function ReactiveVisual({ thumbnail, title, playing, mode, onModeChange, onMaximize, className = '', analyser, intensity = 1 }: Props) {
  const reduced = useReducedMotion();
  return (
    <div className={`reactive-stage ${className}`} data-reactive-visual data-mode={mode} data-playing={playing}>
      <div className="reactive-halo" aria-hidden="true" />
      <div className="reactive-rings" aria-hidden="true"><span/><span/><span/></div>
      <AnimatePresence mode="sync" initial={false}>
        {mode === 'wave' ? (
          <motion.div key="wave" className="visual-wave-wrap" initial={reduced ? false : { opacity: 0, scale: .92 }} animate={{ opacity: 1, scale: 1 }} exit={reduced ? undefined : { opacity: 0, scale: 1.08 }} transition={{ duration: .45, ease: [.22, 1, .36, 1] }} aria-hidden="true">
            <Soundwave analyser={analyser} intensity={intensity} playing={playing} />
            <span className="wave-floor"/>
          </motion.div>
        ) : (
          <motion.div key="art" className="visual-art-wrap" initial={reduced ? false : { opacity: 0, scale: .8 }} animate={{ opacity: 1, scale: 1 }} exit={reduced ? undefined : { opacity: 0, scale: 1.12 }} transition={{ duration: .55, ease: [.22, 1, .36, 1] }} aria-hidden="true">
            <div className="visual-art">{thumbnail ? <img src={thumbnail} alt="" /> : <Music2 size={70}/>}</div>
            <span className="visual-art-orbit"/>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="visual-chrome"><span className="visual-live"><span/>{playing ? 'FEEL THE FREQUENCY' : 'WAITING FOR THE BEAT'}</span><span className="visual-chrome-right"><span className="visual-track-name">{title}</span>{onMaximize && <button type="button" className="visual-maximize" onClick={onMaximize} aria-label="Maximize visual" title="Fullscreen listening mode"><Maximize2 size={17}/></button>}</span></div>
      <div className="visual-modes" role="group" aria-label="Visual style">
        <button className={mode === 'wave' ? 'active' : ''} type="button" onClick={() => onModeChange('wave')} aria-pressed={mode === 'wave'} aria-label="Show soundwave visual"><AudioWaveform size={15}/> Wave</button>
        <button className={mode === 'art' ? 'active' : ''} type="button" onClick={() => onModeChange('art')} aria-pressed={mode === 'art'} aria-label="Show reactive artwork"><Disc3 size={15}/> Artwork</button>
      </div>
    </div>
  );
}

export default memo(ReactiveVisual);
