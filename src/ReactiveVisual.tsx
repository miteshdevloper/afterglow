import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Disc3, Maximize2, Music2, Waves } from 'lucide-react';

export type VisualMode = 'blob' | 'art';

type Props = {
  thumbnail?: string;
  title: string;
  playing: boolean;
  mode: VisualMode;
  onModeChange: (mode: VisualMode) => void;
  onMaximize?: () => void;
  className?: string;
};

export default function ReactiveVisual({ thumbnail, title, playing, mode, onModeChange, onMaximize, className = '' }: Props) {
  const reduced = useReducedMotion();
  return (
    <div className={`reactive-stage ${className}`} data-reactive-visual data-mode={mode} data-playing={playing}>
      <div className="reactive-halo" aria-hidden="true" />
      <div className="reactive-rings" aria-hidden="true"><span/><span/><span/></div>
      <AnimatePresence mode="sync" initial={false}>
        {mode === 'blob' ? (
          <motion.div key="blob" className="visual-blob-wrap" initial={reduced ? false : { opacity: 0, scale: .8, clipPath: 'circle(8% at 50% 50%)' }} animate={{ opacity: 1, scale: 1, clipPath: 'circle(75% at 50% 50%)' }} exit={reduced ? undefined : { opacity: 0, scale: 1.12, clipPath: 'circle(8% at 50% 50%)' }} transition={{ duration: .55, ease: [.22, 1, .36, 1] }} aria-hidden="true">
            <div className="visual-blob">
              <div className="blob-reflection"/>
              <div className="blob-core"/>
              <div className="blob-sheen"/>
              <div className="blob-sparks"><i/><i/><i/><i/><i/><i/></div>
            </div>
          </motion.div>
        ) : (
          <motion.div key="art" className="visual-art-wrap" initial={reduced ? false : { opacity: 0, scale: .8, clipPath: 'circle(8% at 50% 50%)' }} animate={{ opacity: 1, scale: 1, clipPath: 'circle(75% at 50% 50%)' }} exit={reduced ? undefined : { opacity: 0, scale: 1.12, clipPath: 'circle(8% at 50% 50%)' }} transition={{ duration: .55, ease: [.22, 1, .36, 1] }} aria-hidden="true">
            <div className="visual-art">{thumbnail ? <img src={thumbnail} alt="" /> : <Music2 size={70}/>}</div>
            <span className="visual-art-orbit"/>
          </motion.div>
        )}
      </AnimatePresence>
      <div className="visual-chrome"><span className="visual-live"><span/>{playing ? 'FEEL THE FREQUENCY' : 'WAITING FOR THE BEAT'}</span><span className="visual-chrome-right"><span className="visual-track-name">{title}</span>{onMaximize && <button type="button" className="visual-maximize" onClick={onMaximize} aria-label="Maximize visual" title="Fullscreen listening mode"><Maximize2 size={17}/></button>}</span></div>
      <div className="visual-modes" role="group" aria-label="Visual style">
        <button className={mode === 'blob' ? 'active' : ''} type="button" onClick={() => onModeChange('blob')} aria-pressed={mode === 'blob'} aria-label="Show reactive blob"><Waves size={15}/> Blob</button>
        <button className={mode === 'art' ? 'active' : ''} type="button" onClick={() => onModeChange('art')} aria-pressed={mode === 'art'} aria-label="Show reactive artwork"><Disc3 size={15}/> Artwork</button>
      </div>
    </div>
  );
}
