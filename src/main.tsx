import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ArrowDownToLine, ArrowLeft, ArrowRight, ChevronDown, Disc3, FolderOpen, Grid2X2,
  Heart, Headphones, LayoutList, ListMusic, ListPlus, LoaderCircle, Minimize2, Music2,
  Pause, Play, Plus, Search, Shuffle, SkipBack, SkipForward, SlidersHorizontal,
  Sparkles, Trash2, Volume2, VolumeX, X
} from 'lucide-react';
import { motion, AnimatePresence, useReducedMotion } from 'framer-motion';
import ReactiveVisual, { type VisualMode } from './ReactiveVisual';
import { colorFromArtwork, type ArtworkColor } from './artwork-color';
import { DjEngine } from './dj-engine';
import { nativeHaptic, nativeKeepAwake, nativeShell, pushNativeState } from './native';
import './fonts.css';
import './styles.css';

type Track = { id: string; title: string; artist: string; duration: number; thumbnail: string; modifiedAt?: string; youtubeId?: string };
type Playlist = { id: string; name: string; tracks: Track[] };
type View = 'discover' | 'liked' | 'queue' | 'local' | 'playlists';
type BackgroundStyle = 'aura' | 'noir' | 'horizon';
type SortMode = 'title' | 'artist' | 'recent';
type SavePhase = 'preparing' | 'resolving' | 'downloading' | 'saving' | 'complete' | 'error' | 'fallback';
type SaveProgress = { id: string; title: string; phase: SavePhase; downloaded: number; total: number | null; percent: number | null; error?: string };
type SaveStatus = { phase: SavePhase; downloaded?: number; total?: number | null; percent?: number | null };
const formatMB = (bytes: number) => `${(bytes / 1_000_000).toFixed(1)} MB`;
function DownloadProgress({ progress, className = '' }: { progress: SaveProgress; className?: string }) {
  const { phase, percent, downloaded, total } = progress;
  const label = phase === 'preparing' ? 'Preparing download…'
    : phase === 'resolving' ? 'Finding audio…'
    : phase === 'downloading' ? 'Downloading audio…'
    : phase === 'saving' ? 'Saving to your library…'
    : phase === 'complete' ? 'Saved to your library'
    : phase === 'error' ? progress.error || 'Download failed'
    : 'Saving audio…';
  const detail = phase === 'complete' ? 'Ready in Local music'
    : phase === 'error' ? 'Please try again'
    : percent !== null && phase !== 'fallback' ? `${percent}%`
    : downloaded > 0 && phase !== 'fallback' ? `${formatMB(downloaded)}${total ? ` / ${formatMB(total)}` : ''}`
    : '';
  const determinate = percent !== null && phase !== 'fallback' && phase !== 'preparing';
  return <div className={`download-progress ${className} download-${phase}`} role="status" aria-live="polite">
    <div className="download-progress-heading"><span><ArrowDownToLine size={17}/><strong>{label}</strong></span><b>{detail}</b></div>
    <div className="download-progress-track" title={progress.title}>{progress.title}</div>
    <div className={`download-progress-rail ${determinate ? '' : 'indeterminate'}`} role="progressbar" aria-label={`${label} ${progress.title}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={determinate ? percent : undefined} aria-valuetext={detail || label}><span style={determinate ? { width: `${percent}%` } : undefined}/></div>
  </div>;
}
const thumb = (id: string) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
const featured: Track[] = [
  { id: '4NRXx6U8ABQ', title: 'Blinding Lights', artist: 'The Weeknd', duration: 200, thumbnail: thumb('4NRXx6U8ABQ') },
  { id: 'h5EofwRzit0', title: 'Get Lucky', artist: 'Daft Punk', duration: 248, thumbnail: thumb('h5EofwRzit0') },
  { id: 'dX3k_QDnzHE', title: 'Midnight City', artist: 'M83', duration: 244, thumbnail: thumb('dX3k_QDnzHE') },
  { id: 'sBzrzS1Ag_g', title: 'The Less I Know The Better', artist: 'Tame Impala', duration: 216, thumbnail: thumb('sBzrzS1Ag_g') },
  { id: 'HyHNuVaZJ-k', title: 'Feel Good Inc.', artist: 'Gorillaz', duration: 221, thumbnail: thumb('HyHNuVaZJ-k') },
  { id: 'bpOSxM0rNPM', title: 'Do I Wanna Know?', artist: 'Arctic Monkeys', duration: 272, thumbnail: thumb('bpOSxM0rNPM') },
  { id: 'DyDfgMOUjCI', title: 'bad guy', artist: 'Billie Eilish', duration: 194, thumbnail: thumb('DyDfgMOUjCI') },
  { id: 'u5CVsCnxyXg', title: 'No Surprises', artist: 'Radiohead', duration: 228, thumbnail: thumb('u5CVsCnxyXg') }
];
const moods = ['late night drive', 'indie dream', 'lofi beats', 'synthwave', 'jazz after dark'];
const formatTime = (seconds: number) => {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, '0')}`;
};
function readSaved(key: string): Track[] {
  try { const data = JSON.parse(localStorage.getItem(key) || '[]'); return Array.isArray(data) ? data.filter(x => x && (/^[\w-]{11}$/.test(x.id) || /^local-[a-f0-9]{24}$/.test(x.id))) : []; }
  catch { return []; }
}
function playlistTrack({ id, title, artist, duration, thumbnail }: Track): Track {
  return { id, title, artist, duration, thumbnail };
}
function getVideoId(value: string) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    let id = '';
    if (host === 'youtu.be' || host === 'www.youtu.be') id = url.pathname.slice(1).split('/')[0];
    else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host))
      id = url.pathname === '/watch' ? url.searchParams.get('v') || '' : /\/(?:shorts|embed|live)\/([\w-]{11})/.exec(url.pathname)?.[1] || '';
    return /^[\w-]{11}$/.test(id) ? id : null;
  } catch { return /^[\w-]{11}$/.test(value.trim()) ? value.trim() : null; }
}

function App() {
  const [view, setView] = useState<View>('discover');
  const [query, setQuery] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [results, setResults] = useState<Track[]>(featured);
  const [searching, setSearching] = useState(false);
  const [message, setMessage] = useState('');
  const [current, setCurrent] = useState<Track | null>(null);
  const [liked, setLiked] = useState<Track[]>(() => readSaved('afterglow:liked'));
  const [queue, setQueue] = useState<Track[]>(() => readSaved('afterglow:queue'));
  const [localTracks, setLocalTracks] = useState<Track[]>([]);
  const [localFolder, setLocalFolder] = useState('');
  const [localQuery, setLocalQuery] = useState('');
  const [sortMode, setSortMode] = useState<SortMode>('recent');
  const [libraryLayout, setLibraryLayout] = useState<'grid' | 'list'>(() => {
    const saved = localStorage.getItem('afterglow:library-layout');
    // Existing mobile installs defaulted to a busy card grid. Start the new
    // song picker in list mode once, then respect whatever the listener picks.
    if (window.matchMedia('(max-width:700px)').matches && !localStorage.getItem('afterglow:steel-picker')) {
      localStorage.setItem('afterglow:steel-picker', '1');
      localStorage.setItem('afterglow:library-layout', 'list');
      return 'list';
    }
    return saved === 'grid' || saved === 'list' ? saved : window.matchMedia('(max-width:700px)').matches ? 'list' : 'grid';
  });
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
  const [pickerTrack, setPickerTrack] = useState<Track | null>(null);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [playlistCreating, setPlaylistCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveProgress, setSaveProgress] = useState<SaveProgress | null>(null);
  const saveJob = useRef<{ stop: () => void } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [theme, setTheme] = useState(() => localStorage.getItem('afterglow:theme') || 'rose');
  const [calm, setCalm] = useState(() => localStorage.getItem('afterglow:calm') === 'true');
  const [visualMode, setVisualMode] = useState<VisualMode>(() => {
    const saved = localStorage.getItem('afterglow:visual-mode');
    return saved === 'art' ? 'art' : 'wave';
  });
  const [visualIntensity, setVisualIntensity] = useState(() => {
    const saved = Number(localStorage.getItem('afterglow:visual-intensity') || '1');
    return Number.isFinite(saved) ? Math.max(.2, Math.min(1.8, saved)) : 1;
  });
  const [backgroundStyle, setBackgroundStyle] = useState<BackgroundStyle>(() => {
    const saved = localStorage.getItem('afterglow:background');
    return saved === 'noir' || saved === 'horizon' ? saved : 'aura';
  });
  const [autoAccent, setAutoAccent] = useState(() => localStorage.getItem('afterglow:auto-accent') === 'true');
  const [artworkColor, setArtworkColor] = useState<ArtworkColor | null>(null);
  const [mobilePlayerOpen, setMobilePlayerOpen] = useState(false);
  const [visualFullscreen, setVisualFullscreen] = useState(false);
  const [status, setStatus] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(0.8);
  const [djEnabled, setDjEnabled] = useState(() => localStorage.getItem('afterglow:dj') === 'true');
  const [djSeconds, setDjSeconds] = useState(() => Math.max(3, Math.min(12, Number(localStorage.getItem('afterglow:dj-seconds')) || 6)));
  const [recommendations, setRecommendations] = useState<Track[]>([]);
  const [recommendationStatus, setRecommendationStatus] = useState<'idle' | 'loading' | 'error'>('idle');
  const [actionTrack, setActionTrack] = useState<Track | null>(null);
  const [shuffle, setShuffle] = useState(false);
  const [showMobileNav, setShowMobileNav] = useState(false);
  const audio = useRef<HTMLAudioElement>(null);
  const secondAudio = useRef<HTMLAudioElement>(null);
  const engine = useRef<DjEngine | null>(null);
  const nextHandler = useRef<() => void>(() => {});
  const prewarmHandler = useRef<() => void>(() => {});
  const failedTrackIds = useRef(new Set<string>());
  const failedLocalFallback = useRef<string | null>(null);
  const queueRef = useRef(queue);
  queueRef.current = queue;
  const currentRef = useRef(current);
  currentRef.current = current;
  const sourceRef = useRef<Track[]>(featured);
  const sourceCursor = useRef(-1);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef(false);
  const holdOrigin = useRef<{ x: number; y: number } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const shouldPlay = useRef(false);
  const playlistsRef = useRef<Playlist[]>([]);
  const playlistSaveQueue = useRef<Promise<void>>(Promise.resolve());
  const reducedMotion = useReducedMotion();
  const audioContext = useRef<AudioContext | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);
  const beatFrame = useRef<number | null>(null);
  const beatLastSample = useRef(0);
  const beatLevel = useRef(0);
  const closePlayerButton = useRef<HTMLButtonElement>(null);
  const focusCloseButton = useRef<HTMLButtonElement>(null);
  const focusRoot = useRef<HTMLDivElement>(null);
  const modalReturnFocus = useRef<HTMLElement | null>(null);
  const nativeCommand = useRef<(command: string, value?: number) => void>(() => {});
  const nativeBack = useRef<() => boolean>(() => false);
  useEffect(() => () => { saveJob.current?.stop(); saveJob.current = null; }, []);

  useEffect(() => { localStorage.setItem('afterglow:liked', JSON.stringify(liked)); }, [liked]);
  useEffect(() => { localStorage.setItem('afterglow:queue', JSON.stringify(queue)); }, [queue]);
  useEffect(() => { localStorage.setItem('afterglow:theme', theme); }, [theme]);
  useEffect(() => { localStorage.setItem('afterglow:calm', String(calm)); }, [calm]);
  useEffect(() => { localStorage.setItem('afterglow:visual-mode', visualMode); }, [visualMode]);
  useEffect(() => { localStorage.setItem('afterglow:visual-intensity', String(visualIntensity)); }, [visualIntensity]);
  useEffect(() => { localStorage.setItem('afterglow:background', backgroundStyle); }, [backgroundStyle]);
  useEffect(() => { localStorage.setItem('afterglow:auto-accent', String(autoAccent)); }, [autoAccent]);
  useEffect(() => { localStorage.setItem('afterglow:library-layout', libraryLayout); }, [libraryLayout]);
  useEffect(() => { localStorage.setItem('afterglow:dj', String(djEnabled)); localStorage.setItem('afterglow:dj-seconds', String(djSeconds)); engine.current?.configure(djEnabled, djSeconds, volume); }, [djEnabled, djSeconds, volume]);
  useEffect(() => {
    if (!audio.current || !secondAudio.current) return;
    const dj = new DjEngine([audio.current, secondAudio.current], {
      switched: id => {
        const queued = queueRef.current;
        const track = queued.find(item => item.id === id) || sourceRef.current.find(item => item.id === id);
        if (queued[0]?.id === id) setQueue(items => items.slice(1));
        const index = sourceRef.current.findIndex(item => item.id === id);
        if (index >= 0) sourceCursor.current = index;
        if (track) setCurrent(track);
      },
      settled: () => prewarmHandler.current(),
      ready: length => { setStatus('ready'); if (length) setDuration(length); },
      time: (position, length) => { setTime(Math.floor(position)); if (length) setDuration(length); },
      playing: setPlaying,
      blocked: () => { setStatus('ready'); setMessage('Ready to play. Tap play to start this track.'); },
      ended: () => nextHandler.current(),
      error: () => {
        const currentId = engine.current?.trackId;
        if (currentId && failedLocalFallback.current !== currentId && engine.current?.isUsingDownloadedCopy) {
          failedLocalFallback.current = currentId;
          engine.current.dropDownloaded(currentId);
          setMessage('Offline copy could not play. Trying online audio…');
          engine.current.load(currentId, true);
          return;
        }
        if (currentId) failedTrackIds.current.add(currentId);
        const choices = new Set([...sourceRef.current, ...queueRef.current].map(track => track.id));
        if (currentId && [...choices].some(id => !failedTrackIds.current.has(id))) {
          setMessage('This song is unavailable. Skipping to the next one…');
          setTimeout(() => {
            if (engine.current?.trackId === currentId && !engine.current.isPlaying) nextHandler.current();
          }, 350);
        } else {
          setStatus('error');
          setMessage('These tracks could not be played. Check the files or your connection.');
        }
      }
    });
    engine.current = dj;
    dj.configure(djEnabled, djSeconds, volume);
    return () => { engine.current = null; dj.dispose(); };
  }, []);
  useEffect(() => {
    let cancelled = false;
    fetch('/api/playlists').then(response => {
      if (!response.ok) throw new Error('Playlists unavailable.');
      return response.json();
    }).then(data => {
      if (!cancelled && Array.isArray(data.playlists)) { playlistsRef.current = data.playlists; setPlaylists(data.playlists); }
    }).catch(() => { if (!cancelled) setMessage('Playlists could not be loaded.'); });
    return () => { cancelled = true; };
  }, []);
  useEffect(() => {
    if (!autoAccent || !current || current.id.startsWith('local-')) { setArtworkColor(null); return; }
    let cancelled = false;
    colorFromArtwork(current.id).then(color => { if (!cancelled) setArtworkColor(color); }).catch(() => { if (!cancelled) setArtworkColor(null); });
    return () => { cancelled = true; };
  }, [current?.id, autoAccent]);
  useEffect(() => {
    document.body.classList.toggle('player-modal-open', mobilePlayerOpen);
    const background = document.querySelectorAll<HTMLElement>('.main-content,.sidebar,.player-bar,.mobile-tabs');
    background.forEach(element => { element.inert = mobilePlayerOpen; });
    if (mobilePlayerOpen) closePlayerButton.current?.focus();
    return () => { document.body.classList.remove('player-modal-open'); background.forEach(element => { element.inert = false; }); };
  }, [mobilePlayerOpen]);
  useEffect(() => {
    if (!visualFullscreen) return;
    document.body.classList.add('player-modal-open');
    const background = document.querySelectorAll<HTMLElement>('.main-content,.sidebar,.player-bar,.mobile-tabs');
    background.forEach(item => { item.inert = true; });
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusCloseButton.current?.focus();
    const root = focusRoot.current;
    void root?.requestFullscreen?.().catch(() => {});
    const fullscreenChange = () => {
      if (!document.fullscreenElement) setVisualFullscreen(false);
    };
    document.addEventListener('fullscreenchange', fullscreenChange);
    return () => {
      document.removeEventListener('fullscreenchange', fullscreenChange);
      if (document.fullscreenElement === root) void document.exitFullscreen().catch(() => {});
      background.forEach(item => { item.inert = false; });
      document.body.classList.remove('player-modal-open');
      previousFocus?.focus();
    };
  }, [visualFullscreen]);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setPickerTrack(null);
      setActionTrack(null);
      setPlaylistCreating(false);
      setMobilePlayerOpen(false);
      setVisualFullscreen(false);
      setShowMobileNav(false);
    };
    window.addEventListener('keydown', key);
    return () => { window.removeEventListener('keydown', key); if (beatFrame.current !== null) cancelAnimationFrame(beatFrame.current); void audioContext.current?.close(); };
  }, []);
  useEffect(() => {
    // Lock-screen, headset and notification commands enter through this hook.
    window.__afterglowNative = { command: (command, value) => nativeCommand.current(command, value) };
    window.__afterglowBack = () => nativeBack.current();
    return () => {
      delete window.__afterglowNative;
      delete window.__afterglowBack;
    };
  }, []);
  useEffect(() => {
    if (!pickerTrack && !actionTrack && !mobilePlayerOpen && !visualFullscreen) return;
    const picker = !!pickerTrack || !!actionTrack;
    const dialog = document.querySelector<HTMLElement>(pickerTrack ? '.playlist-picker' : actionTrack ? '.track-action-sheet' : visualFullscreen ? '.fullscreen-listening' : '.mobile-now-playing');
    if (!dialog) return;
    modalReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (picker) {
      for (const item of document.querySelectorAll<HTMLElement>('.main-content,.sidebar,.player-bar,.mobile-tabs')) item.inert = true;
      dialog.querySelector<HTMLElement>('input,button')?.focus();
    }
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return;
      const choices = [...dialog.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),select:not(:disabled)')].filter(item => item.getClientRects().length);
      if (!choices.length) return;
      const first = choices[0], last = choices[choices.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    };
    document.addEventListener('keydown', trap);
    return () => {
      document.removeEventListener('keydown', trap);
      if (picker) for (const item of document.querySelectorAll<HTMLElement>('.main-content,.sidebar,.player-bar,.mobile-tabs')) item.inert = false;
      modalReturnFocus.current?.focus();
    };
  }, [pickerTrack, actionTrack, mobilePlayerOpen, visualFullscreen]);
  const enableAudioVisualization = () => {
    engine.current?.enableAudio();
    analyser.current = engine.current?.analysis || null;
  };
  const stopBeatLoop = () => {
    if (beatFrame.current !== null) cancelAnimationFrame(beatFrame.current);
    beatFrame.current = null;
    beatLevel.current = 0;
    document.querySelectorAll<HTMLElement>('[data-reactive-visual]').forEach(element => {
      for (const band of ['beat', 'bass', 'mid', 'high']) element.style.setProperty(`--${band}`, '0');
    });
  };
  const startBeatLoop = () => {
    stopBeatLoop();
    if (calm || window.matchMedia('(prefers-reduced-motion: reduce)').matches || !analyser.current) return;
    const bins = new Uint8Array(analyser.current.frequencyBinCount);
    // Only the visible stage needs per-frame CSS variable writes. Keep the
    // visualizer separate from React state so audio analysis never renders App.
    const stages = [...document.querySelectorAll<HTMLElement>('[data-reactive-visual]')]
      .filter(element => visualFullscreen ? element.classList.contains('fullscreen-reactive')
        : mobilePlayerOpen ? element.classList.contains('mobile-reactive')
          : element.classList.contains('hero-reactive'));
    beatLastSample.current = 0;
    const frame = (now: number) => {
      if (!analyser.current || document.hidden) { beatFrame.current = requestAnimationFrame(frame); return; }
      if (now - beatLastSample.current < 33) { beatFrame.current = requestAnimationFrame(frame); return; }
      beatLastSample.current = now;
      analyser.current.getByteFrequencyData(bins);
      const band = (from: number, to: number, ceiling: number) => {
        let total = 0;
        for (let i = from; i < to; i++) total += bins[i];
        return Math.min(1, total / ((to - from) * ceiling) * visualIntensity);
      };
      const bass = band(1, 5, 165), mid = band(5, 25, 145), high = band(25, 70, 105);
      beatLevel.current += (bass - beatLevel.current) * (bass > beatLevel.current ? .4 : .13);
      stages.forEach(element => {
        element.style.setProperty('--beat', beatLevel.current.toFixed(3));
        element.style.setProperty('--bass', beatLevel.current.toFixed(3));
        element.style.setProperty('--mid', mid.toFixed(3));
        element.style.setProperty('--high', high.toFixed(3));
      });
      beatFrame.current = requestAnimationFrame(frame);
    };
    beatFrame.current = requestAnimationFrame(frame);
  };
  useEffect(() => {
    if (playing) startBeatLoop(); else stopBeatLoop();
    const onVisibilityChange = () => { if (document.hidden) stopBeatLoop(); else if (playing) startBeatLoop(); };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (beatFrame.current !== null) cancelAnimationFrame(beatFrame.current);
    };
  }, [playing, calm, visualIntensity, mobilePlayerOpen, visualFullscreen]);
  const refreshLocal = async () => {
    try {
      const response = await fetch('/api/local');
      if (!response.ok) throw new Error('Could not read the after glow audio folder.');
      const data = await response.json();
      setLocalTracks(data.tracks);
      setLocalFolder(data.folder || '');
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Could not read local music.'); }
  };
  useEffect(() => { void refreshLocal(); }, []);
  useEffect(() => {
    engine.current?.setDownloadedTracks(localTracks);
    // A previously downloaded playlist item must not wait on YouTube if its
    // first online attempt is still resolving. Never interrupt audible media.
    if (current && !current.id.startsWith('local-') && localTracks.some(track => track.youtubeId === current.id)
      && engine.current?.trackId === current.id && !engine.current.isPlaying
      && status === 'loading') {
      engine.current.load(current.id, true);
    }
  }, [localTracks]);
  useEffect(() => {
    if (view !== 'local') return;
    void refreshLocal();
    const refreshWhenVisible = () => {
      if (!document.hidden) void refreshLocal();
    };
    document.addEventListener('visibilitychange', refreshWhenVisible);
    return () => document.removeEventListener('visibilitychange', refreshWhenVisible);
  }, [view]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code === 'Space' && !pickerTrack && !mobilePlayerOpen && !visualFullscreen && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLButtonElement)) {
        event.preventDefault();
         if (engine.current && status === 'ready') { if (!engine.current.isPlaying) void engine.current.play().catch(() => {}); else engine.current.pause(); }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [status, pickerTrack, actionTrack, mobilePlayerOpen, visualFullscreen]);
  const openFullscreen = useCallback(() => { setMobilePlayerOpen(false); setVisualFullscreen(true); }, []);

  useEffect(() => {
    if (!current || !engine.current || engine.current.trackId === current.id) return;
    setStatus('loading'); setTime(0); setDuration(current.duration || 0); setPlaying(false);
    engine.current.load(current.id, shouldPlay.current, true);
    shouldPlay.current = false;
  }, [current?.id]);

  const importFiles = async (files: FileList | null) => {
    if (!files?.length) return;
    setImporting(true);
    let added = 0;
    const failures: string[] = [];
    for (const file of Array.from(files)) {
      try {
        const response = await fetch('/api/local/upload', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'x-filename': file.name }, body: file });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Upload failed.');
        added++;
      } catch (error) { failures.push(`${file.name}: ${error instanceof Error ? error.message : 'Upload failed'}`); }
    }
    await refreshLocal(); setView('local'); setImporting(false);
    setMessage(failures.length ? failures.join(' · ') : `${added} track${added === 1 ? '' : 's'} saved to after glow audio.`);
    if (fileInput.current) fileInput.current.value = '';
  };
  const removeLocal = async (track: Track) => {
    if (!window.confirm(`Delete "${track.title}" from the after glow audio folder? This deletes the file from disk.`)) return;
    const response = await fetch(`/api/local/${track.id}`, { method: 'DELETE' });
    if (!response.ok) { setMessage('Could not delete this file.'); return; }
    await refreshLocal();
    setQueue(items => items.filter(x => x.id !== track.id));
    setLiked(items => items.filter(x => x.id !== track.id));
    if (current?.id === track.id) { engine.current?.stop(); setCurrent(null); setStatus('idle'); }
  };
  const saveCurrent = async () => {
    if (!current || current.id.startsWith('local-') || saveJob.current) return;
    if (localTracks.some(track => track.youtubeId === current.id)) {
      setMessage('Already downloaded. Available for offline playback.');
      return;
    }
    const track = current;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollController: AbortController | undefined;
    const stop = () => {
      active = false;
      clearTimeout(timer);
      pollController?.abort();
    };
    const job = { stop };
    saveJob.current = job;
    setSaving(true);
    setSaveProgress({ id: track.id, title: track.title, phase: 'preparing', downloaded: 0, total: null, percent: null });
    setMessage('');
    const poll = async () => {
      if (!active) return;
      pollController = new AbortController();
      try {
        const response = await fetch(`/api/save-status/${track.id}`, { signal: pollController.signal });
        if (!active) return;
        if (response.status === 404) {
          setSaveProgress(previous => previous?.id === track.id ? { ...previous, phase: 'fallback', percent: null } : previous);
          return; // Desktop servers may not expose progress.
        }
        if (!response.ok) throw new Error('Progress unavailable');
        const data = await response.json() as SaveStatus;
        if (!active) return;
        if (['resolving', 'downloading', 'saving', 'complete', 'error'].includes(data.phase)) {
          setSaveProgress(previous => previous?.id === track.id ? {
            ...previous, phase: data.phase,
            downloaded: typeof data.downloaded === 'number' && Number.isFinite(data.downloaded) ? Math.max(0, data.downloaded) : previous.downloaded,
            total: typeof data.total === 'number' && Number.isFinite(data.total) && data.total > 0 ? data.total : null,
            percent: typeof data.percent === 'number' && Number.isFinite(data.percent) ? Math.max(0, Math.min(100, Math.round(data.percent))) : null
          } : previous);
        }
        if (data.phase === 'complete' || data.phase === 'error') return;
      } catch {
        if (!active) return;
        // An unavailable progress endpoint must not interrupt the save itself.
      }
      if (active) timer = setTimeout(() => void poll(), 550);
    };
    timer = setTimeout(() => void poll(), 550);
    try {
      const response = await fetch(`/api/save/${track.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: track.title }) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Could not save this track.');
      await refreshLocal();
      if (active) {
        setSaveProgress(previous => previous?.id === track.id ? { ...previous, phase: 'complete', percent: 100 } : previous);
        setMessage('Saved to after glow audio. Find it under Local music.');
      }
    } catch (error) {
      if (active) {
        const text = error instanceof Error ? error.message : 'Could not save this track.';
        setSaveProgress(previous => previous?.id === track.id ? { ...previous, phase: 'error', error: text, percent: null } : previous);
        setMessage(text);
      }
    } finally {
      stop();
      if (saveJob.current === job) {
        saveJob.current = null;
        setSaving(false);
      }
    }
  };

  const playTrack = (track: Track, source?: Track[]) => {
    setMessage('');
    if (source || !engine.current?.trackId || !failedTrackIds.current.has(track.id)) failedTrackIds.current.clear();
    failedLocalFallback.current = null;
    enableAudioVisualization();
    shouldPlay.current = true;
    if (source) { sourceRef.current = source; sourceCursor.current = source.findIndex(item => item.id === track.id); }
    else {
      const index = sourceRef.current.findIndex(item => item.id === track.id);
      if (index >= 0) sourceCursor.current = index;
    }
    if (queueRef.current[0]?.id === track.id) setQueue(items => items.slice(1));
    else if (view === 'queue') setQueue(items => {
      const index = items.findIndex(item => item.id === track.id);
      return index < 0 ? items : items.filter((_, position) => position !== index);
    });
    if (current?.id === track.id) {
      shouldPlay.current = false;
      if (engine.current?.element.ended || status === 'error') {
        setStatus('loading');
        engine.current?.load(track.id, true);
      } else if (status === 'ready') void engine.current?.play().catch(() => setMessage('Press play again to start audio.'));
      return;
    }
    setCurrent(track);
  };

  const togglePlay = () => {
    nativeHaptic();
    enableAudioVisualization();
    if (!current) { playTrack(featured[0]); return; }
    if (status === 'error') { setCurrent(null); setTimeout(() => playTrack(current), 0); return; }
    if (status !== 'ready' || !engine.current) return;
    if (!engine.current.isPlaying) void engine.current.play().catch(() => setMessage('Press play again to start audio.'));
    else engine.current.pause();
  };

  const nextTrack = () => {
    const queued = queueRef.current[0];
    if (queued) return queued;
    const list = sourceRef.current;
    if (!list.length) return null;
    const index = list.findIndex(item => item.id === currentRef.current?.id);
    const cursor = index < 0 ? sourceCursor.current : index;
    if (shuffle && list.length > 1) {
      const offset = 1 + Math.floor(Math.random() * (list.length - 1));
      return list[(Math.max(cursor, 0) + offset) % list.length];
    }
    return list[(cursor + 1) % list.length];
  };
  prewarmHandler.current = () => engine.current?.preload(currentRef.current ? nextTrack()?.id || null : null);
  const next = () => {
    const track = nextTrack();
    if (track) {
      // Retain the failed-ID set while automatically skipping unavailable files.
      const failed = new Set(failedTrackIds.current);
      playTrack(track);
      if (failed.size) failedTrackIds.current = failed;
    }
  };
  nextHandler.current = next;
  const previous = () => {
    if (engine.current && engine.current.element.currentTime > 3) { engine.current.seek(0); return; }
    const list = sourceRef.current;
    if (!list.length) return;
    const index = list.findIndex(item => item.id === currentRef.current?.id);
    playTrack(list[((index < 0 ? sourceCursor.current : index) - 1 + list.length) % list.length]);
  };

  nativeCommand.current = (command, value) => {
    if (command === 'play') {
      if (engine.current && !engine.current.isPlaying && status === 'ready')
        void engine.current.play().catch(() => setMessage('Press play again to start audio.'));
    } else if (command === 'pause') engine.current?.pause();
    else if (command === 'toggle') togglePlay();
    else if (command === 'next') next();
    else if (command === 'previous') previous();
    else if (command === 'seek' && typeof value === 'number' && Number.isFinite(value))
      engine.current?.seek(Math.max(0, value / 1000));
    else if (command === 'stop') engine.current?.pause();
  };
  nativeBack.current = () => {
    if (visualFullscreen) { setVisualFullscreen(false); return true; }
    if (mobilePlayerOpen) { setMobilePlayerOpen(false); return true; }
    if (pickerTrack) { setPickerTrack(null); return true; }
    if (actionTrack) { setActionTrack(null); return true; }
    if (playlistCreating) { setPlaylistCreating(false); return true; }
    if (showMobileNav) { setShowMobileNav(false); return true; }
    return false;
  };
  useEffect(() => {
    if (!nativeShell) return;
    const track = currentRef.current;
    pushNativeState(track ? {
      id: track.id,
      title: track.title,
      artist: track.artist,
      playing: playing || status === 'loading',
      position: time,
      duration,
      canNext: !!nextTrack(),
      canPrev: !!track,
      artwork: /^[\w-]{11}$/.test(track.id) ? `https://i.ytimg.com/vi/${track.id}/hqdefault.jpg` : ''
    } : null);
  }, [current?.id, current?.title, current?.artist, playing, status, time, duration, queue.length, shuffle, localTracks]);
  useEffect(() => {
    nativeKeepAwake(visualFullscreen);
    return () => nativeKeepAwake(false);
  }, [visualFullscreen]);

  const toggleLike = (track: Track) => setLiked(items =>
    items.some(x => x.id === track.id) ? items.filter(x => x.id !== track.id) : [track, ...items]
  );
  const addQueue = (track: Track) => {
    if (queueRef.current.some(item => item.id === track.id)) { setMessage('Already in your queue.'); return; }
    setQueue(items => [...items, playlistTrack(track)]); setMessage('Added to your queue.');
  };
  const playNext = (track: Track) => {
    setQueue(items => [playlistTrack(track), ...items.filter(item => item.id !== track.id)]); setMessage('Playing next.');
  };
  const moveQueue = (index: number, delta: number) => setQueue(items => {
    const target = index + delta;
    if (target < 0 || target >= items.length) return items;
    const next = [...items]; [next[index], next[target]] = [next[target], next[index]]; return next;
  });
  const movePlaylistTrack = (index: number, delta: number) => {
    if (!activePlaylistId) return;
    commitPlaylists(playlistsRef.current.map(p => {
      if (p.id !== activePlaylistId || index + delta < 0 || index + delta >= p.tracks.length) return p;
      const tracks = [...p.tracks];
      [tracks[index], tracks[index + delta]] = [tracks[index + delta], tracks[index]];
      if (sourceRef.current.length === p.tracks.length
        && sourceRef.current.every((item, position) => item.id === p.tracks[position].id)) {
        sourceRef.current = tracks;
        sourceCursor.current = tracks.findIndex(item => item.id === currentRef.current?.id);
      }
      return { ...p, tracks };
    }));
  };
  const commitPlaylists = (next: Playlist[]) => {
    playlistsRef.current = next;
    setPlaylists(next);
    playlistSaveQueue.current = playlistSaveQueue.current.catch(() => {}).then(async () => {
      const response = await fetch('/api/playlists', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ playlists: playlistsRef.current }) });
      if (!response.ok) throw new Error((await response.json()).error || 'Could not save playlists.');
    }).catch(error => { setMessage(error instanceof Error ? error.message : 'Could not save playlists.'); });
  };
  const createPlaylist = () => {
    const name = newPlaylistName.trim().slice(0, 80);
    if (!name) return;
    const playlist: Playlist = { id: crypto.randomUUID(), name, tracks: pickerTrack ? [playlistTrack(pickerTrack)] : [] };
    commitPlaylists([...playlistsRef.current, playlist]);
    setNewPlaylistName('');
    setPlaylistCreating(false);
    if (pickerTrack) { setMessage(`Added to ${name}.`); setPickerTrack(null); }
    else { setActivePlaylistId(playlist.id); setView('playlists'); }
  };
  const addToPlaylist = (playlistId: string, track: Track) => {
    const playlist = playlistsRef.current.find(x => x.id === playlistId);
    if (!playlist) return;
    if (playlist.tracks.some(x => x.id === track.id)) { setMessage(`Already in ${playlist.name}.`); setPickerTrack(null); return; }
    commitPlaylists(playlistsRef.current.map(x => x.id === playlistId ? { ...x, tracks: [...x.tracks, playlistTrack(track)] } : x));
    setMessage(`Added to ${playlist.name}.`);
    setPickerTrack(null);
  };
  const removeFromPlaylist = (trackId: string) => {
    if (!activePlaylistId) return;
    commitPlaylists(playlistsRef.current.map(x => x.id === activePlaylistId ? { ...x, tracks: x.tracks.filter(t => t.id !== trackId) } : x));
  };
  useEffect(() => {
    const ids = queue.slice(0, 2).filter(track => !track.id.startsWith('local-') && !localTracks.some(local => local.youtubeId === track.id)).map(track => track.id);
    if (!queue.length && current) {
      const list = sourceRef.current;
      const index = list.findIndex(track => track.id === current.id);
      for (let offset = 1; offset <= 2 && list.length > offset; offset++) {
        const track = list[(index + offset) % list.length];
        if (track && !track.id.startsWith('local-') && !localTracks.some(local => local.youtubeId === track.id) && track.id !== current.id) ids.push(track.id);
      }
    }
    // Server prefetch resolves stream URLs only. Do not request full audio here.
    for (const id of [...new Set(ids)].slice(0, 2)) void fetch(`/api/prefetch/${encodeURIComponent(id)}`, { method: 'POST' }).catch(() => {});
    prewarmHandler.current();
  }, [queue, current?.id, djEnabled, shuffle, localTracks]);

  useEffect(() => {
    if (!current) return;
    const controller = new AbortController();
    setRecommendationStatus('loading');
    const params = new URLSearchParams({ seed: current.id, artist: current.artist, title: current.title });
    void fetch(`/api/recommendations?${params}`, { signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('Recommendations unavailable');
        const data = await response.json();
        return Array.isArray(data.tracks) ? data.tracks as Track[] : Array.isArray(data.recommendations) ? data.recommendations as Track[] : [];
      })
      .then(tracks => { setRecommendations(tracks.filter(track => track && typeof track.id === 'string' && track.id !== current.id)); setRecommendationStatus('idle'); })
      .catch(() => { if (!controller.signal.aborted) setRecommendationStatus('error'); });
    return () => controller.abort();
  }, [current?.id]);

  const holdProps = (track: Track) => ({
    onPointerDown: (event: React.PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      held.current = false;
      holdOrigin.current = { x: event.clientX, y: event.clientY };
      if (holdTimer.current) clearTimeout(holdTimer.current);
      holdTimer.current = setTimeout(() => { held.current = true; setActionTrack(track); }, 550);
    },
    onPointerMove: (event: React.PointerEvent) => {
      const origin = holdOrigin.current;
      if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) > 12) {
        if (holdTimer.current) clearTimeout(holdTimer.current);
        holdOrigin.current = null;
      }
    },
    onPointerUp: () => { if (holdTimer.current) clearTimeout(holdTimer.current); holdOrigin.current = null; },
    onPointerCancel: () => { if (holdTimer.current) clearTimeout(holdTimer.current); holdOrigin.current = null; },
    onPointerLeave: () => { if (holdTimer.current) clearTimeout(holdTimer.current); holdOrigin.current = null; },
    onContextMenu: (event: React.MouseEvent) => { event.preventDefault(); held.current = true; setActionTrack(track); },
    onClick: (event: React.MouseEvent) => {
      if (held.current) { event.preventDefault(); held.current = false; return; }
      playTrack(track, view === 'playlists' && activePlaylistId ? playlistsRef.current.find(p => p.id === activePlaylistId)?.tracks : view === 'queue' ? undefined : visible);
    }
  });

  const doSearch = async (input = query) => {
    const text = input.trim();
    if (!text) { setSearchTerm(''); setResults(featured); setView('discover'); return; }
    setQuery(text); setView('discover'); setShowMobileNav(false); setMessage('');
    const id = getVideoId(text);
    setSearching(true);
    try {
      if (id) {
        const response = await fetch(`/api/track/${id}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error);
        setResults([data.track]); setSearchTerm('your link');
        playTrack(data.track);
      } else {
        const response = await fetch(`/api/search?q=${encodeURIComponent(text)}`);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Search failed.');
        setResults(data.tracks); setSearchTerm(text);
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : 'Search failed.'); }
    finally { setSearching(false); }
  };

  const activePlaylist = playlists.find(x => x.id === activePlaylistId) || null;
  const downloadedIds = useMemo(() => new Set(localTracks.map(track => track.youtubeId).filter((id): id is string => !!id)), [localTracks]);
  const useGrid = libraryLayout === 'grid' && (view === 'local' || view === 'liked' || (view === 'playlists' && !!activePlaylist));
  const visibleUnsorted = view === 'liked' ? liked : view === 'queue' ? queue : view === 'local' ? localTracks : view === 'playlists' ? activePlaylist?.tracks || [] : results;
  const visible = useMemo(() => (view === 'local')
    ? visibleUnsorted.filter(track => `${track.title} ${track.artist}`.toLowerCase().includes(localQuery.toLowerCase().trim())).sort((a, b) => sortMode === 'title' ? a.title.localeCompare(b.title) : sortMode === 'artist' ? a.artist.localeCompare(b.artist) : (Date.parse(b.modifiedAt || '') || 0) - (Date.parse(a.modifiedAt || '') || 0))
    : visibleUnsorted, [view, visibleUnsorted, activePlaylist, localQuery, sortMode]);
  const title = view === 'liked' ? 'Favorites' : view === 'queue' ? 'Up next' : view === 'local' ? 'Local music' : view === 'playlists' ? activePlaylist?.name || 'Playlists' : searchTerm ? `Results for “${searchTerm}”` : 'Songs';
  const hero = current || featured[0];
  const heroImage = current?.id.startsWith('local-') ? featured[0].thumbnail : `https://i.ytimg.com/vi/${hero.id}/maxresdefault.jpg`;

  const TrackRow = ({ track, index }: { track: Track; index: number }) => {
    const active = track.id === current?.id;
    const isLiked = liked.some(x => x.id === track.id);
    return (
      <div className={`track-row ${active ? 'active' : ''}`} key={track.id}>
        <button className="row-main" {...holdProps(track)} aria-label={`Play ${track.title} by ${track.artist}`}>
          <span className="track-number">{active && playing ? <span className="tiny-bars"><i/><i/><i/></span> : String(index + 1).padStart(2, '0')}</span>
          <span className="row-art">{track.thumbnail ? <img src={track.thumbnail} alt="" loading="lazy" /> : <Music2 size={19}/>}<span className="row-art-play"><Play size={14} fill="currentColor" /></span></span>
          <span className="row-meta"><strong>{track.title}</strong><small>{track.artist}{(downloadedIds.has(track.id) || track.id.startsWith('local-')) && <span className="offline-badge"> · OFFLINE</span>}</small></span>
        </button>
        <span className="row-duration">{track.duration ? formatTime(track.duration) : '—'}</span>
        {(view === 'queue' || (view === 'playlists' && activePlaylist)) && <span className="track-reorder">
          <button aria-label={`Move ${track.title} up`} disabled={index === 0} onClick={() => view === 'queue' ? moveQueue(index, -1) : movePlaylistTrack(index, -1)}>↑</button>
          <button aria-label={`Move ${track.title} down`} disabled={index === visible.length - 1} onClick={() => view === 'queue' ? moveQueue(index, 1) : movePlaylistTrack(index, 1)}>↓</button>
        </span>}
        <button className={`icon-btn row-action ${isLiked ? 'is-liked' : ''}`} title={isLiked ? 'Remove from favorites' : 'Add to favorites'} aria-label={isLiked ? `Remove ${track.title} from favorites` : `Favorite ${track.title}`} onClick={() => toggleLike(track)}>
          <Heart size={17} fill={isLiked ? 'currentColor' : 'none'} />
        </button>
        {view === 'playlists' && activePlaylist ?
          <button className="icon-btn row-action" title="Remove from playlist" aria-label={`Remove ${track.title} from ${activePlaylist.name}`} onClick={() => removeFromPlaylist(track.id)}><X size={17}/></button> :
          view === 'local' ?
          <button className="icon-btn row-action" title="Delete file from after glow audio" aria-label={`Delete ${track.title} from after glow audio`} onClick={() => void removeLocal(track)}><X size={17}/></button> :
          view === 'queue' ?
          <button className="icon-btn row-action" title="Remove from queue" aria-label={`Remove ${track.title} from queue`} onClick={() => setQueue(items => items.filter(x => x.id !== track.id))}><X size={17}/></button> :
          <button className="icon-btn row-action" title="Add to queue" aria-label={`Add ${track.title} to queue`} onClick={() => addQueue(track)}><Plus size={18}/></button>}
        <button className="icon-btn row-action playlist-row-action" title="Add to playlist" aria-label={`Add ${track.title} to playlist`} onClick={() => setPickerTrack(track)}><ListPlus size={18}/></button>
        <button className="icon-btn row-action track-more-action" title="More song actions" aria-label={`More actions for ${track.title}`} onClick={() => setActionTrack(track)}>•••</button>
      </div>
    );
  };

  return (
    <div className={`app-shell view-${view} theme-${theme} bg-${backgroundStyle} ${calm ? 'calm-mode' : ''}`} style={autoAccent && artworkColor ? { '--accent': artworkColor.accent, '--accent-dark': artworkColor.dark, '--accent-ink': artworkColor.ink } as React.CSSProperties : undefined}>
      <aside className={`sidebar ${showMobileNav ? 'sidebar-open' : ''}`}>
        <div className="brand"><div className="brand-symbol"><span/><span/><span/><span/></div><span className="brand-name"><span>afterglow<span className="brand-dot">.</span></span><small className="brand-studio">LJ STUDIO</small></span></div>
        <div className="side-section-label">YOUR SPACE</div>
        <nav className="side-nav" aria-label="Main navigation">
          <button className={view === 'discover' ? 'selected' : ''} onClick={() => { setView('discover'); setShowMobileNav(false); }}><Sparkles size={19}/><span>Discover</span></button>
          <button className={view === 'liked' ? 'selected' : ''} onClick={() => { setView('liked'); setShowMobileNav(false); }}><Heart size={19}/><span>Favorites</span><small>{liked.length || ''}</small></button>
          <button className={view === 'queue' ? 'selected' : ''} onClick={() => { setView('queue'); setShowMobileNav(false); }}><ListMusic size={19}/><span>My queue</span><small>{queue.length || ''}</small></button>
          <button className={view === 'local' ? 'selected' : ''} onClick={() => { setView('local'); setShowMobileNav(false); }}><FolderOpen size={19}/><span>Local music</span><small>{localTracks.length || ''}</small></button>
          <button className={view === 'playlists' ? 'selected' : ''} onClick={() => { setView('playlists'); setActivePlaylistId(null); setShowMobileNav(false); }}><ListPlus size={19}/><span>Playlists</span><small>{playlists.length || ''}</small></button>
          <button className={settingsOpen ? 'selected' : ''} onClick={() => setSettingsOpen(!settingsOpen)} aria-expanded={settingsOpen}><SlidersHorizontal size={19}/><span>Customize</span></button>
        </nav>
        <input ref={fileInput} type="file" accept="audio/*,.mp3,.m4a,.aac,.ogg,.opus,.wav,.flac,.webm" multiple hidden onChange={event => void importFiles(event.target.files)} />
        {settingsOpen && <div className="settings-panel">
          <span>MAKE IT YOURS</span>
          <div className="theme-swatches" aria-label="Accent theme">{(['rose','violet','mint','gold'] as const).map(color => <button key={color} title={`${color} theme`} aria-label={`${color} theme`} aria-pressed={theme === color} className={`swatch swatch-${color} ${theme === color ? 'chosen' : ''}`} onClick={() => setTheme(color)}/>)}</div>
          <label><span>Match artwork colors</span><input type="checkbox" checked={autoAccent} onChange={event => setAutoAccent(event.target.checked)}/></label>
          <label><span>Ambient motion</span><input type="checkbox" checked={!calm} onChange={event => setCalm(!event.target.checked)}/></label>
           <label><span>Artwork visual</span><input type="checkbox" checked={visualMode === 'art'} onChange={event => setVisualMode(event.target.checked ? 'art' : 'wave')}/></label>
           <div className="dj-settings"><label><span>DJ crossfade</span><input type="checkbox" checked={djEnabled} onChange={event => setDjEnabled(event.target.checked)}/></label><div className="dj-duration"><span>Fade duration <strong>{djSeconds}s</strong></span><input aria-label="Crossfade duration in seconds" type="range" min="3" max="12" step="1" value={djSeconds} disabled={!djEnabled} onChange={event => setDjSeconds(Number(event.target.value))}/></div></div>
          <div className="settings-range"><span>Visual intensity <strong>{Math.round(visualIntensity * 100)}%</strong></span><input aria-label="Visual intensity" type="range" min=".2" max="1.8" step=".1" value={visualIntensity} onChange={event => setVisualIntensity(Number(event.target.value))}/></div>
          <div className="settings-backdrops"><span>BACKDROP</span><div>{(['aura','noir','horizon'] as const).map(style => <button key={style} onClick={() => setBackgroundStyle(style)} aria-pressed={backgroundStyle === style} className={backgroundStyle === style ? 'selected' : ''}>{style}</button>)}</div></div>
          <div className="settings-credit">CRAFTED BY <strong>LJ STUDIO</strong></div>
        </div>}
        <div className="side-divider"/>
        <div className="side-section-label">FIND YOUR MOOD</div>
        <div className="mood-links">
          {moods.map((mood, i) => <button key={mood} onClick={() => doSearch(mood)}><span className={`mood-dot mood-${i}`}/>{mood}<ArrowRight size={14}/></button>)}
        </div>
        <div className="sidebar-spacer"/>
        <div className="side-note"><div className="note-icon"><Headphones size={21}/></div><strong>Your music, ready to play.</strong><p>Search online or play your saved tracks offline.</p></div>
        <div className="side-footer"><span className="online-dot"/> YOUR PERSONAL LISTENING SPACE</div>
      </aside>

      {showMobileNav && <button className="mobile-scrim" aria-label="Close menu" onClick={() => setShowMobileNav(false)}/>}
      <main className="main-content">
        <header className="topbar">
          <button className="mobile-menu" onClick={() => setShowMobileNav(true)} aria-label="Open menu"><ListMusic size={23}/></button>
          <span className="ipod-title" aria-hidden="true">afterglow<span>.</span></span>
          <div className="breadcrumb"><span>YOUR SPACE</span><span className="slash">/</span><strong>{view === 'discover' ? 'Discover' : view === 'liked' ? 'Favorites' : view === 'local' ? 'Local music' : view === 'playlists' ? 'Playlists' : 'My queue'}</strong></div>
          <form className="search-box" onSubmit={event => { event.preventDefault(); void doSearch(); }}>
            <Search size={19} className="search-icon"/>
            <input value={query} onChange={event => setQuery(event.target.value)} placeholder="Search songs, artists, or paste a YouTube link" aria-label="Search songs or paste a YouTube link"/>
            {query && <button type="button" className="search-clear" onClick={() => { setQuery(''); setSearchTerm(''); setResults(featured); }} aria-label="Clear search"><X size={16}/></button>}
            <button type="submit" className="search-submit" aria-label="Search">{searching ? <LoaderCircle size={17} className="spin"/> : <ArrowRight size={18}/>}</button>
          </form>
          <div className="top-avatar" title="Your personal space">A</div>
        </header>

        <div className="page-content">
          <div className="eyebrow"><span className="eyebrow-line"/> MUSIC</div>
          <section className="hero" aria-label="Featured music">
            <div className="hero-ambient" style={{ backgroundImage: `url("${heroImage}")` }}/>
            <div className="hero-grid"/>
            <div className="hero-copy">
              <div className="hero-tag">{current ? 'NOW PLAYING' : 'AFTERGLOW'}</div>
              <AnimatePresence mode="wait"><motion.div key={current?.id || 'welcome'} initial={reducedMotion ? false : { opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} exit={reducedMotion ? undefined : { opacity: 0, y: -12 }} transition={{ duration: reducedMotion ? 0 : 0.32 }}>
                <h1 title={current?.title}>{current ? hero.title : 'Your music.'}</h1>
                <p>{current ? hero.artist : 'Search, play, and keep your favorites offline.'}</p>
              </motion.div></AnimatePresence>
              <button className="hero-cta" onClick={() => current ? togglePlay() : playTrack(featured[0])}>
                {current && playing ? <Pause size={17} fill="currentColor"/> : <Play size={17} fill="currentColor"/>}
                {current && playing ? 'Pause' : current ? 'Play' : 'Play music'}
                <span className="cta-arrow"><ArrowRight size={17}/></span>
              </button>
            </div>
            <ReactiveVisual className="hero-reactive" thumbnail={hero.thumbnail} title={hero.title} playing={playing} mode={visualMode} onModeChange={setVisualMode} onMaximize={openFullscreen} analyser={analyser} intensity={visualIntensity}/>
          </section>

          <div className="content-grid">
            <div className="library-column">
              <div className="section-heading"><div>{view === 'playlists' && activePlaylist && <button className="playlist-back" onClick={() => setActivePlaylistId(null)}><ArrowLeft size={15}/> All playlists</button>}<div className="section-kicker">{view === 'playlists' ? 'YOUR PLAYLISTS' : 'LIBRARY'}</div><h2>{title}</h2><p>{view === 'liked' ? 'Tracks you liked.' : view === 'queue' ? 'Songs coming up next.' : view === 'local' ? 'Saved and imported audio. Available offline.' : view === 'playlists' ? activePlaylist ? `${activePlaylist.tracks.length} tracks · YouTube and local audio.` : 'Make a playlist from your favorite tracks.' : searchTerm ? `${results.length} tracks found.` : 'Pick a track to play.'}</p></div><span className="track-count">{view === 'playlists' && !activePlaylist ? `${playlists.length} PLAYLISTS` : `${String(visible.length).padStart(2, '0')} TRACKS`}</span></div>
              {view === 'local' && localFolder && <div className="folder-location"><FolderOpen size={15}/><span title={localFolder}>{localFolder}</span><button onClick={() => navigator.clipboard.writeText(localFolder).then(() => setMessage('Folder path copied.')).catch(() => setMessage(localFolder))}>Copy path</button></div>}
              {view === 'local' && <div className="local-actions"><button className="import-button" disabled={importing} onClick={() => fileInput.current?.click()}>{importing ? <LoaderCircle size={17} className="spin"/> : <Plus size={17}/>} {importing ? 'Adding music…' : 'Add music to after glow audio'}</button><button className="refresh-button" onClick={() => void refreshLocal()}>Refresh folder</button></div>}
              {view === 'playlists' && activePlaylist && <div className="dj-playlist-controls"><button className="import-button" disabled={!activePlaylist.tracks.length} onClick={() => { if (activePlaylist.tracks.length) playTrack(activePlaylist.tracks[0], activePlaylist.tracks); }}><Play size={16}/> Play playlist in order</button><label><input type="checkbox" checked={djEnabled} onChange={event => setDjEnabled(event.target.checked)}/> DJ crossfade</label><label>Fade {djSeconds}s <input type="range" min="3" max="12" step="1" value={djSeconds} disabled={!djEnabled} aria-label="Playlist crossfade duration" onChange={event => setDjSeconds(Number(event.target.value))}/></label></div>}
              {view === 'playlists' && !activePlaylist ? <>
                <div className="playlist-create">
                  {playlistCreating ? <form onSubmit={event => { event.preventDefault(); createPlaylist(); }}><input autoFocus maxLength={80} placeholder="Give this playlist a name" aria-label="Playlist name" value={newPlaylistName} onChange={event => setNewPlaylistName(event.target.value)}/><button type="submit" disabled={!newPlaylistName.trim()}>Create</button><button type="button" onClick={() => setPlaylistCreating(false)} aria-label="Cancel"><X size={17}/></button></form> :
                    <button className="import-button" onClick={() => setPlaylistCreating(true)}><Plus size={17}/> New playlist</button>}
                </div>
                <div className="playlist-grid">{playlists.map((playlist, index) => <div className="playlist-card" key={playlist.id}>
                  <button className="playlist-cover" onClick={() => { setActivePlaylistId(playlist.id); setLocalQuery(''); }} aria-label={`Open ${playlist.name}`}>
                    <div className="playlist-mosaic">{playlist.tracks.slice(0, 4).map(track => track.thumbnail ? <img key={track.id} src={track.thumbnail} alt=""/> : <span key={track.id}><Music2 size={25}/></span>)}{!playlist.tracks.length && <ListMusic size={42}/>}</div>
                    <span className="playlist-cover-index">{String(index + 1).padStart(2, '0')}</span>
                  </button>
                  <div className="playlist-card-info"><button onClick={() => { setActivePlaylistId(playlist.id); setLocalQuery(''); }}><strong>{playlist.name}</strong><small>{playlist.tracks.length} tracks</small></button><button title={`Delete ${playlist.name}`} aria-label={`Delete playlist ${playlist.name}`} onClick={() => { if (window.confirm(`Delete playlist "${playlist.name}"? Your audio files will not be deleted.`)) commitPlaylists(playlistsRef.current.filter(p => p.id !== playlist.id)); }}><Trash2 size={17}/></button></div>
                </div>)}</div>
                {!playlists.length && <div className="empty-state"><ListMusic size={31}/><strong>Your first mix starts here.</strong><span>Create a playlist, then add YouTube tracks and local music to it.</span></div>}
              </> : <>
                {(view === 'local' || (view === 'playlists' && !!activePlaylist)) && <div className="library-tools"><label><Search size={16}/><input value={localQuery} onChange={event => setLocalQuery(event.target.value)} placeholder="Find in this collection" aria-label="Find in collection"/></label>{view === 'local' && <select aria-label="Sort tracks" value={sortMode} onChange={event => setSortMode(event.target.value as SortMode)}><option value="recent">Recently added</option><option value="title">Title A–Z</option><option value="artist">Artist A–Z</option></select>}<div className="layout-switch" role="group" aria-label="Library layout"><button className={libraryLayout === 'grid' ? 'selected' : ''} aria-label="Grid view" aria-pressed={libraryLayout === 'grid'} onClick={() => setLibraryLayout('grid')}><Grid2X2 size={17}/></button><button className={libraryLayout === 'list' ? 'selected' : ''} aria-label="List view" aria-pressed={libraryLayout === 'list'} onClick={() => setLibraryLayout('list')}><LayoutList size={17}/></button></div></div>}
                {view === 'liked' && <div className="library-tools liked-tools"><span>THE TRACKS YOU KEPT</span><div className="layout-switch" role="group" aria-label="Library layout"><button className={libraryLayout === 'grid' ? 'selected' : ''} aria-label="Grid view" aria-pressed={libraryLayout === 'grid'} onClick={() => setLibraryLayout('grid')}><Grid2X2 size={17}/></button><button className={libraryLayout === 'list' ? 'selected' : ''} aria-label="List view" aria-pressed={libraryLayout === 'list'} onClick={() => setLibraryLayout('list')}><LayoutList size={17}/></button></div></div>}
                {visible.length ? useGrid ? <div className="cover-grid">{visible.map(track => <div className="cover-card" key={track.id}>
                  <button className="cover-art" {...holdProps(track)} aria-label={`Play ${track.title}`} style={!track.thumbnail ? { '--cover-hue': `${[...track.id].reduce((n, char) => n + char.charCodeAt(0), 0) % 360}deg` } as React.CSSProperties : undefined}>{track.thumbnail ? <img src={track.thumbnail} alt=""/> : <span className="cover-fallback"><Music2 size={38}/><span>{track.title.slice(0, 1).toUpperCase()}</span></span>}<span className="cover-play"><Play size={20} fill="currentColor"/></span></button>
                   <div className="cover-info"><strong title={track.title}>{track.title}</strong><span>{track.artist}{(downloadedIds.has(track.id) || track.id.startsWith('local-')) && <span className="offline-badge"> · OFFLINE</span>}</span></div>
                  <div className="cover-actions"><button aria-label={`Favorite ${track.title}`} title="Favorite" className={liked.some(x => x.id === track.id) ? 'is-liked' : ''} onClick={() => toggleLike(track)}><Heart size={16} fill={liked.some(x => x.id === track.id) ? 'currentColor' : 'none'}/></button><button aria-label={`Queue ${track.title}`} title="Add to queue" onClick={() => addQueue(track)}><Plus size={17}/></button><button aria-label={`Add ${track.title} to playlist`} title="Add to playlist" onClick={() => setPickerTrack(track)}><ListPlus size={17}/></button><button className="track-more-action" aria-label={`More actions for ${track.title}`} onClick={() => setActionTrack(track)}>•••</button>{view === 'playlists' && <span className="playlist-reorder"><button disabled={activePlaylist?.tracks.findIndex(t => t.id === track.id) === 0} aria-label={`Move ${track.title} up`} onClick={() => movePlaylistTrack(activePlaylist!.tracks.findIndex(t => t.id === track.id), -1)}>↑</button><button disabled={activePlaylist?.tracks.findIndex(t => t.id === track.id) === activePlaylist!.tracks.length - 1} aria-label={`Move ${track.title} down`} onClick={() => movePlaylistTrack(activePlaylist!.tracks.findIndex(t => t.id === track.id), 1)}>↓</button></span>}{view === 'local' && <button aria-label={`Delete ${track.title} from local library`} title="Delete file from disk" onClick={() => void removeLocal(track)}><Trash2 size={16}/></button>}{view === 'playlists' && <button aria-label={`Remove ${track.title} from playlist`} title="Remove from playlist" onClick={() => removeFromPlaylist(track.id)}><X size={17}/></button>}</div>
                </div>)}</div> : <div className="track-list"><div className="list-header"><span>TRACK</span><span>TIME</span><span/><span/><span/></div>{visible.map((track, index) => <TrackRow key={track.id} track={track} index={index}/>)}</div> :
                  <div className="empty-state"><Music2 size={30}/><strong>It's quiet in here.</strong><span>{localQuery ? 'No tracks match that search.' : view === 'liked' ? 'Tap a heart on a song to save it here.' : view === 'queue' ? 'Add songs to your queue with the plus button.' : view === 'local' ? 'Put audio files in your local library, or use the add button above.' : view === 'playlists' ? 'Add tracks to this playlist from Discover or Local music.' : 'Try another search or paste a YouTube link.'}</span></div>}
              </>}
              {view === 'discover' && !searchTerm && <button className="explore-more" onClick={() => doSearch('new indie music 2025')}>Find more music <ArrowRight size={18}/></button>}
              {current && <section className="recommendations-panel" aria-label="Recommended songs"><h3>More like {current.title}</h3>{recommendationStatus === 'loading' && <p>Finding your next favorite…</p>}{recommendationStatus === 'error' && <p>Recommendations unavailable right now.</p>}<div className="recommendations-list">{recommendations.map(track => <div className="recommendation-item" key={track.id}><span>{track.thumbnail && <img src={track.thumbnail} alt="" loading="lazy"/>}{track.title} — {track.artist}</span><button onClick={() => playNext(track)}>Play next</button><button onClick={() => addQueue(track)}>Add to queue</button><button onClick={() => setPickerTrack(track)}>Add to playlist</button></div>)}</div></section>}
            </div>
            <aside className="right-column">
              <div className="now-card">
                <div className="card-topline"><span><span className="live-indicator"/> ON THE DECK</span><Disc3 size={18}/></div>
                <div className="card-cover">{hero.thumbnail ? <img src={hero.thumbnail} alt={`${hero.title} artwork`}/> : <Music2 size={42}/>}<div className="card-cover-shine"/></div>
                <div className="card-track-info"><span className="card-small">CURRENT VIBE</span><strong>{hero.title}</strong><span>{hero.artist}</span></div>
                <div className="card-wave" aria-hidden="true">{Array.from({ length: 38 }, (_, index) => <i key={index} style={{ height: `${12 + ((index * 31 + 17) % 34)}px`, animationDelay: `${(index % 9) * -0.14}s`, animationPlayState: playing ? 'running' : 'paused' }}/>)}</div>
                <div className="card-bottom">SOUND GOOD? <span>IT'S YOURS.</span></div>
              </div>
              <div className="tip-card"><span className="tip-sparkle">✳</span><div><strong>Know exactly what you want?</strong><p>Paste any YouTube video link in the search bar. We'll find the audio for you.</p></div></div>
            </aside>
          </div>
          <footer className="page-footer"><span>AFTERGLOW / LJ STUDIO</span><span>KEEP LISTENING. KEEP FEELING.</span></footer>
        </div>
      </main>

      {saveProgress && !mobilePlayerOpen && <DownloadProgress progress={saveProgress} className="download-progress-floating"/>}
      <div className="player-bar">
        <div className="player-track">
          <motion.div layoutId={reducedMotion ? undefined : 'now-playing-art'} className="player-art">{current?.thumbnail ? <img src={current.thumbnail} alt=""/> : <Music2 size={21}/>}</motion.div>
          <div className="player-meta"><strong>{current?.title || 'Nothing playing yet'}</strong><span>{current?.artist || 'Find something that moves you'}</span></div>
          <button className="player-open" aria-label="Open full-screen player" onClick={() => setMobilePlayerOpen(true)}/>
          {current && <button className={`icon-btn player-heart ${liked.some(x => x.id === current.id) ? 'is-liked' : ''}`} aria-label="Toggle favorite" title="Toggle favorite" onClick={() => toggleLike(current)}><Heart size={18} fill={liked.some(x => x.id === current.id) ? 'currentColor' : 'none'}/></button>}
        </div>
        <div className="player-center">
          <div className="player-controls">
            <button className={`icon-btn small-control ${shuffle ? 'control-on' : ''}`} title="Shuffle" aria-label="Shuffle" aria-pressed={shuffle} onClick={() => setShuffle(!shuffle)}><Shuffle size={17}/></button>
            <button className="icon-btn" title="Previous track" aria-label="Previous track" onClick={previous}><SkipBack size={20} fill="currentColor"/></button>
            <button className="main-play" title={playing ? 'Pause' : 'Play'} aria-label={playing ? 'Pause' : 'Play'} onClick={togglePlay} disabled={status === 'loading'}>{status === 'loading' ? <LoaderCircle size={19} className="spin"/> : playing ? <Pause size={19} fill="currentColor"/> : <Play size={19} fill="currentColor"/>}</button>
            <button className="icon-btn" title="Next track" aria-label="Next track" onClick={next}><SkipForward size={20} fill="currentColor"/></button>
            <button className="icon-btn small-control" title="Queue" aria-label="Show queue" onClick={() => setView('queue')}><ListMusic size={18}/></button>
          </div>
           <div className="timeline"><span>{formatTime(time)}</span><input aria-label="Seek" type="range" min="0" max={duration || 1} value={Math.min(time, duration || 1)} onChange={event => { engine.current?.seek(Number(event.target.value)); }} style={{ '--progress': `${duration ? time / duration * 100 : 0}%` } as React.CSSProperties}/><span>{formatTime(duration)}</span></div>
        </div>
        <div className="player-extra">
          {current && !current.id.startsWith('local-') && <button className="icon-btn download-btn" disabled={saving || downloadedIds.has(current.id)} onClick={() => void saveCurrent()} title={downloadedIds.has(current.id) ? 'Already downloaded — available offline' : 'Save audio to after glow audio'} aria-label={downloadedIds.has(current.id) ? 'Already downloaded' : 'Save audio to after glow audio'}>{saving ? <LoaderCircle size={19} className="spin"/> : <ArrowDownToLine size={19}/>}</button>}
          {volume === 0 ? <VolumeX size={19}/> : <Volume2 size={19}/>}
          <input aria-label="Volume" type="range" min="0" max="1" step="0.01" value={volume} onChange={event => setVolume(Number(event.target.value))} style={{ '--progress': `${volume * 100}%` } as React.CSSProperties}/>
        </div>
      </div>
      <nav className="mobile-tabs" aria-label="Mobile navigation">
        {([{ id: 'discover', label: 'Discover', Icon: Sparkles },{ id: 'liked', label: 'Liked', Icon: Heart },{ id: 'local', label: 'Local', Icon: FolderOpen },{ id: 'playlists', label: 'Playlists', Icon: ListPlus },{ id: 'queue', label: 'Queue', Icon: ListMusic }] as const).map(({ id, label, Icon }) =>
          <button key={id} className={view === id ? 'selected' : ''} aria-current={view === id ? 'page' : undefined} onClick={() => { setView(id); if (id === 'playlists') setActivePlaylistId(null); setMobilePlayerOpen(false); }}><Icon size={20}/><span>{label}</span></button>)}
      </nav>
      <AnimatePresence>
        {mobilePlayerOpen && <motion.div className="mobile-now-playing" role="dialog" aria-modal="true" aria-label="Now playing" initial={reducedMotion ? false : { y: '100%', opacity: .8 }} animate={{ y: 0, opacity: 1 }} exit={reducedMotion ? undefined : { y: '100%', opacity: .8 }} transition={reducedMotion ? { duration: 0 } : { type: 'spring', damping: 32, stiffness: 320 }}>
          <div className="mobile-now-top"><button ref={closePlayerButton} onClick={() => setMobilePlayerOpen(false)} aria-label="Close player"><ChevronDown size={26}/></button><span>NOW PLAYING</span><button onClick={() => { setMobilePlayerOpen(false); setView('queue'); }} aria-label="Open queue"><ListMusic size={21}/></button></div>
          <motion.div layoutId={reducedMotion ? undefined : 'now-playing-art'} className="mobile-reactive-shell"><ReactiveVisual className="mobile-reactive" thumbnail={hero.thumbnail} title={hero.title} playing={playing} mode={visualMode} onModeChange={setVisualMode} onMaximize={openFullscreen} analyser={analyser} intensity={visualIntensity}/></motion.div>
          <div className="mobile-now-details"><div><span className="section-kicker">AFTERGLOW · LJ STUDIO</span><h2>{current?.title || 'Nothing playing'}</h2><p>{current?.artist || 'Choose a track from your library'}</p></div>{current && <button className={`icon-btn ${liked.some(x => x.id === current.id) ? 'is-liked' : ''}`} onClick={() => toggleLike(current)} aria-label="Toggle favorite"><Heart size={22} fill={liked.some(x => x.id === current.id) ? 'currentColor' : 'none'}/></button>}</div>
           <div className="mobile-now-timeline"><input aria-label="Seek in full player" type="range" min="0" max={duration || 1} value={Math.min(time, duration || 1)} onChange={event => { engine.current?.seek(Number(event.target.value)); }} style={{ '--progress': `${duration ? time / duration * 100 : 0}%` } as React.CSSProperties}/><div><span>{formatTime(time)}</span><span>{formatTime(duration)}</span></div></div>
          <div className="ipod-wheel" role="group" aria-label="Player controls">
            <button className="wheel-menu" onClick={() => setMobilePlayerOpen(false)} aria-label="Close player">MENU</button>
            <button className="wheel-previous" onClick={previous} aria-label="Previous track"><SkipBack size={24} fill="currentColor"/></button>
            <button className="wheel-select" onClick={togglePlay} disabled={status === 'loading'} aria-label={playing ? 'Pause' : 'Play'}>{status === 'loading' ? <LoaderCircle size={25} className="spin"/> : playing ? <Pause size={26} fill="currentColor"/> : <Play size={26} fill="currentColor"/>}</button>
            <button className="wheel-next" onClick={next} aria-label="Next track"><SkipForward size={24} fill="currentColor"/></button>
            <button className="wheel-bottom" onClick={() => { setMobilePlayerOpen(false); setView('queue'); }} aria-label="Open queue"><ListMusic size={22}/></button>
          </div>
          <div className="ipod-actions"><button onClick={() => setShuffle(!shuffle)} className={shuffle ? 'control-on' : ''} aria-label="Shuffle" aria-pressed={shuffle}><Shuffle size={17}/> Shuffle</button><button onClick={() => { if (current) { setMobilePlayerOpen(false); setPickerTrack(current); } }} disabled={!current} aria-label="Add current track to playlist"><ListPlus size={17}/> Add to playlist</button></div>
            <label className="mobile-now-volume"><Volume2 size={18}/><span>Volume</span><input aria-label="Volume in full player" type="range" min="0" max="1" step="0.01" value={volume} onChange={event => setVolume(Number(event.target.value))}/><strong>{Math.round(volume * 100)}%</strong></label>
            {saveProgress && <DownloadProgress progress={saveProgress} className="download-progress-modal"/>}
           {current && !current.id.startsWith('local-') && <button className="mobile-save-track" disabled={saving || downloadedIds.has(current.id)} onClick={() => void saveCurrent()}><ArrowDownToLine size={18}/>{downloadedIds.has(current.id) ? 'Downloaded · available offline' : saving && saveProgress?.id === current.id ? saveProgress.percent !== null ? `Downloading ${saveProgress.percent}%` : saveProgress.phase === 'preparing' ? 'Preparing download…' : 'Saving to your library…' : 'Save this track offline'}</button>}
        </motion.div>}
      </AnimatePresence>
      {visualFullscreen && <div ref={focusRoot} className="fullscreen-listening" role="dialog" aria-modal="true" aria-label="Fullscreen listening mode">
        <ReactiveVisual className="fullscreen-reactive" thumbnail={hero.thumbnail} title={hero.title} playing={playing} mode={visualMode} onModeChange={setVisualMode} analyser={analyser} intensity={visualIntensity}/>
        <div className="fullscreen-toolbar"><span>AFTERGLOW <i/> JUST THE MUSIC</span><button ref={focusCloseButton} onClick={() => setVisualFullscreen(false)} aria-label="Minimize visual" title="Exit fullscreen"><Minimize2 size={19}/> Minimize</button></div>
        <div className="fullscreen-playback"><div className="fullscreen-track"><strong>{current?.title || 'Find your frequency'}</strong><span>{current?.artist || 'Pick a track to start'}</span></div><div className="fullscreen-controls"><button onClick={previous} aria-label="Previous"><SkipBack size={23} fill="currentColor"/></button><button className="fullscreen-play" onClick={togglePlay} disabled={status === 'loading'} aria-label={playing ? 'Pause' : 'Play'}>{status === 'loading' ? <LoaderCircle className="spin" size={22}/> : playing ? <Pause size={22} fill="currentColor"/> : <Play size={22} fill="currentColor"/>}</button><button onClick={next} aria-label="Next"><SkipForward size={23} fill="currentColor"/></button></div><span className="fullscreen-time">{formatTime(time)} / {formatTime(duration)}</span></div>
      </div>}
      <AnimatePresence>{pickerTrack && <motion.div className="playlist-picker-backdrop" role="presentation" initial={reducedMotion ? false : { opacity: 0 }} animate={{ opacity: 1 }} exit={reducedMotion ? undefined : { opacity: 0 }} onMouseDown={event => { if (event.target === event.currentTarget) { setPickerTrack(null); setPlaylistCreating(false); } }}>
        <motion.div className="playlist-picker" role="dialog" aria-modal="true" aria-label="Add to playlist" initial={reducedMotion ? false : { opacity: 0, y: 22, scale: .96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={reducedMotion ? undefined : { opacity: 0, y: 20, scale: .96 }} transition={{ duration: reducedMotion ? 0 : .24 }}>
          <div className="playlist-picker-head"><div><span className="section-kicker">KEEP THIS ONE</span><h3>Add to playlist</h3><p>{pickerTrack.title}</p></div><button aria-label="Close playlist picker" onClick={() => { setPickerTrack(null); setPlaylistCreating(false); }}><X size={21}/></button></div>
          <div className="playlist-picker-list">{playlists.map(playlist => <button key={playlist.id} onClick={() => addToPlaylist(playlist.id, pickerTrack)}><span className="picker-cover"><ListMusic size={20}/></span><span><strong>{playlist.name}</strong><small>{playlist.tracks.length} tracks</small></span><Plus size={18}/></button>)}</div>
          {playlistCreating ? <form className="picker-create" onSubmit={event => { event.preventDefault(); createPlaylist(); }}><input autoFocus maxLength={80} placeholder="Playlist name" aria-label="New playlist name" value={newPlaylistName} onChange={event => setNewPlaylistName(event.target.value)}/><button disabled={!newPlaylistName.trim()} type="submit">Create & add</button></form> : <button className="picker-new" onClick={() => setPlaylistCreating(true)}><Plus size={19}/> Make a new playlist</button>}
        </motion.div>
      </motion.div>}</AnimatePresence>
      {actionTrack && <div className="track-action-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) setActionTrack(null); }}><div className="track-action-sheet" role="dialog" aria-modal="true" aria-label={`Actions for ${actionTrack.title}`}><h3>{actionTrack.title}</h3><button onClick={() => { toggleLike(actionTrack); setActionTrack(null); }}>{liked.some(item => item.id === actionTrack.id) ? 'Remove from favorites' : 'Add to favorites'}</button><button onClick={() => { playNext(actionTrack); setActionTrack(null); }}>Play next</button><button onClick={() => { addQueue(actionTrack); setActionTrack(null); }}>Add to queue</button><button onClick={() => { setPickerTrack(actionTrack); setActionTrack(null); }}>Add to playlist</button>{view === 'queue' && <button onClick={() => { setQueue(items => items.filter(item => item.id !== actionTrack.id)); setActionTrack(null); }}>Remove from queue</button>}{view === 'playlists' && activePlaylist && <button onClick={() => { removeFromPlaylist(actionTrack.id); setActionTrack(null); }}>Remove from playlist</button>}{view === 'local' && <button onClick={() => { void removeLocal(actionTrack); setActionTrack(null); }}>Delete local file</button>}<button onClick={() => setActionTrack(null)}>Cancel</button></div></div>}
      <audio ref={audio} preload="metadata"/>
      <audio ref={secondAudio} preload="metadata"/>
      <AnimatePresence>{message && <motion.div className="toast" role="status" initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 10 }}><span>{message}</span><button onClick={() => setMessage('')} aria-label="Dismiss notification"><X size={17}/></button></motion.div>}</AnimatePresence>
    </div>
  );
}

// The native frame has already applied Android's system-bar insets. CSS
// safe-area env() values must not be applied again inside that WebView.
if (nativeShell) document.documentElement.classList.add('native-shell');
createRoot(document.getElementById('root')!).render(<App/>);
