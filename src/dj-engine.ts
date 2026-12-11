export type DeckEvents = {
  switched: (id: string) => void;
  settled: () => void;
  ready: (duration: number) => void;
  time: (time: number, duration: number) => void;
  playing: (playing: boolean) => void;
  blocked: () => void;
  ended: () => void;
  error: () => void;
};

// One MediaElementSource per element for its entire lifetime. The outgoing
// element is reused for the next preload after a fade completes.
export class DjEngine {
  private context: AudioContext | null = null;
  private gains: GainNode[] = [];
  private analyser: AnalyserNode | null = null;
  private active = 0;
  private standbyId: string | null = null;
  private currentId: string | null = null;
  private fading = false;
  private fadeFrame = 0;
  private fadeStart = 0;
  private fadeElapsed = 0;
  private fadeDuration = 0;
  private fadeFrom = 0;
  private fadeTo = 1;
  private token = 0;
  private pendingStart: (() => void) | null = null;
  private volume = .8;
  private enabled = false;
  private seconds = 6;
  private onEvents: DeckEvents;
  private decks: [HTMLAudioElement, HTMLAudioElement];
  private downloaded = new Map<string, string>();

  constructor(decks: [HTMLAudioElement, HTMLAudioElement], events: DeckEvents) {
    this.decks = decks;
    this.onEvents = events;
    decks.forEach((deck, i) => {
      deck.preload = 'metadata';
      deck.addEventListener('canplay', () => {
        if (i !== this.active) return;
        this.onEvents.ready(this.duration());
      });
      deck.addEventListener('play', () => { if (i === this.active) this.onEvents.playing(true); });
      deck.addEventListener('pause', () => { if (i === this.active && !this.fading) this.onEvents.playing(false); });
      deck.addEventListener('timeupdate', () => {
        if (i !== this.active) return;
        this.onEvents.time(deck.currentTime, this.duration());
        this.maybeFade();
      });
      deck.addEventListener('durationchange', () => { if (i === this.active) this.onEvents.ready(this.duration()); });
      deck.addEventListener('ended', () => {
        if (i !== this.active || this.fading) return;
        this.onEvents.ended();
      });
      deck.addEventListener('error', () => {
        if (i === this.active) this.onEvents.error();
        else this.clearStandby();
      });
    });
    this.applyVolume();
  }

  get element() { return this.decks[this.active]; }
  get analysis() { return this.analyser; }
  get isPlaying() { return !this.element.paused; }
  get trackId() { return this.currentId; }
  private duration() { return Number.isFinite(this.element.duration) ? this.element.duration : 0; }
  private url(id: string) {
    const local = id.startsWith('local-') ? id : this.downloaded.get(id);
    return local ? `/api/local/${encodeURIComponent(local)}` : `/api/stream/${encodeURIComponent(id)}`;
  }
  setDownloadedTracks(tracks: Array<{ id: string; youtubeId?: string | null }>) {
    this.downloaded = new Map(tracks
      .filter(track => track.youtubeId && /^[\w-]{11}$/.test(track.youtubeId) && /^local-[a-f0-9]{24}$/.test(track.id))
      .map(track => [track.youtubeId!, track.id]));
  }
  isDownloaded(id: string) { return id.startsWith('local-') || this.downloaded.has(id); }
  dropDownloaded(id: string) { this.downloaded.delete(id); }
  get isUsingDownloadedCopy() {
    return !!this.currentId && !this.currentId.startsWith('local-') && this.element.src.includes('/api/local/');
  }

  enableAudio() {
    try {
      if (!this.context) {
        const context = new AudioContext();
        const analyser = context.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = .75;
        this.gains = this.decks.map(deck => {
          const gain = context.createGain();
          context.createMediaElementSource(deck).connect(gain);
          gain.connect(analyser);
          return gain;
        });
        analyser.connect(context.destination);
        this.context = context;
        this.analyser = analyser;
        this.applyVolume();
      }
      void this.context.resume();
    } catch { /* Native media playback remains available where Web Audio is unsupported. */ }
  }

  configure(enabled: boolean, seconds: number, volume: number) {
    this.enabled = enabled;
    this.seconds = Math.max(3, Math.min(12, seconds));
    this.volume = volume;
    if (!enabled && this.fading) this.finishFade();
    this.applyVolume();
  }

  private applyVolume() {
    if (this.context) {
      this.decks.forEach(deck => { deck.volume = 1; });
      this.gains.forEach((gain, i) => {
        const level = this.fading ? (i === this.active ? this.fadeTo : this.fadeFrom) : i === this.active ? 1 : 0;
        gain.gain.value = this.volume * level;
      });
    } else {
      this.decks.forEach((deck, i) => { deck.volume = i === this.active ? this.volume : 0; });
    }
  }

  load(id: string, autoplay: boolean, transition = false) {
    if (transition && !this.fading && this.standbyId === id && this.decks[1 - this.active].readyState >= 2) {
      if (this.enabled && this.context && this.isPlaying && autoplay) {
        this.startFade();
        return;
      }
      // A ready deck is useful even with DJ switched off. Handoff avoids a
      // second audio request and the decode/buffering pause between songs.
      this.cancelFade();
      const previous = this.element;
      if (this.pendingStart) previous.removeEventListener('canplay', this.pendingStart);
      this.pendingStart = null;
      ++this.token;
      previous.pause();
      this.active = 1 - this.active;
      this.currentId = id;
      this.standbyId = null;
      this.applyVolume();
      this.onEvents.switched(id);
      this.onEvents.time(this.element.currentTime, this.duration());
      this.onEvents.ready(this.duration());
      if (autoplay) void this.play().catch(() => this.onEvents.blocked());
      this.clearStandby();
      return;
    }
    this.cancelFade();
    const deck = this.element;
    deck.pause();
    this.clearStandby();
    this.currentId = id;
    const token = ++this.token;
    if (this.pendingStart) deck.removeEventListener('canplay', this.pendingStart);
    this.pendingStart = null;
    deck.src = this.url(id);
    deck.load();
    this.onEvents.time(0, 0);
    this.onEvents.playing(false);
    this.applyVolume();
    if (autoplay) {
      const start = () => {
        deck.removeEventListener('canplay', start);
        this.pendingStart = null;
        if (token === this.token) void this.play().catch(() => this.onEvents.blocked());
      };
      this.pendingStart = start;
      deck.addEventListener('canplay', start, { once: true });
      if (deck.readyState >= 2) start();
    }
  }

  preload(id: string | null) {
    if (!id || id === this.currentId || this.fading) { this.clearStandby(); return; }
    if (id === this.standbyId) return;
    const deck = this.decks[1 - this.active];
    deck.pause();
    deck.src = this.url(id);
    deck.load(); // metadata only; never request a whole track intentionally
    this.standbyId = id;
    this.applyVolume();
  }

  private clearStandby() {
    if (this.fading) return;
    const deck = this.decks[1 - this.active];
    deck.pause();
    deck.removeAttribute('src');
    deck.load();
    this.standbyId = null;
  }

  private maybeFade() {
    if (!this.enabled || !this.context || this.fading || !this.standbyId || this.element.paused) return;
    const remaining = this.duration() - this.element.currentTime;
    if (remaining > 0 && remaining <= this.seconds && this.decks[1 - this.active].readyState >= 2) this.startFade();
  }

  private startFade() {
    const incoming = this.decks[1 - this.active];
    if (!this.standbyId || incoming.readyState < 2) return;
    this.fading = true;
    this.fadeFrom = 0;
    this.fadeTo = 1;
    this.fadeElapsed = 0;
    this.fadeDuration = this.seconds * 1000;
    this.fadeStart = performance.now();
    const id = this.standbyId;
    void incoming.play().then(() => {
      if (!this.fading || this.standbyId !== id) { incoming.pause(); return; }
      // Swap ownership immediately: old deck's ended event cannot advance twice.
      this.active = 1 - this.active;
      this.currentId = id;
      this.standbyId = null;
      this.onEvents.switched(id);
      this.onEvents.time(incoming.currentTime, this.duration());
      this.onEvents.ready(this.duration());
      this.onEvents.playing(true);
      this.tickFade(performance.now());
    }).catch(() => {
      this.fading = false;
      this.clearStandby();
      this.applyVolume();
      if (this.element.ended) this.onEvents.ended();
    });
  }

  private tickFade = (now: number) => {
    if (!this.fading) return;
    const t = Math.min(1, (this.fadeElapsed + now - this.fadeStart) / this.fadeDuration);
    // The active deck is incoming; equal-power sin/cos gains.
    this.fadeTo = Math.sin(t * Math.PI / 2);
    this.fadeFrom = Math.cos(t * Math.PI / 2);
    this.applyVolume();
    if (t >= 1) this.finishFade();
    else this.fadeFrame = requestAnimationFrame(this.tickFade);
  };

  private finishFade() {
    if (!this.fading) return;
    cancelAnimationFrame(this.fadeFrame);
    this.fading = false;
    this.fadeElapsed = 0;
    this.clearStandby();
    this.applyVolume();
    this.onEvents.settled();
  }

  private cancelFade() { this.finishFade(); }
  async play() {
    this.enableAudio();
    if (this.fading) { this.fadeStart = performance.now(); }
    await this.element.play();
  }
  pause() {
    if (this.fading) this.finishFade();
    this.decks.forEach(deck => deck.pause());
  }
  seek(time: number) {
    if (this.fading) this.finishFade();
    this.element.currentTime = time;
    this.onEvents.time(time, this.duration());
  }
  stop() {
    this.pause();
    ++this.token;
    if (this.pendingStart) this.element.removeEventListener('canplay', this.pendingStart);
    this.pendingStart = null;
    this.clearStandby();
    this.element.removeAttribute('src');
    this.element.load();
    this.currentId = null;
  }
  dispose() {
    this.stop();
    void this.context?.close();
  }
}
