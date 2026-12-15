/**
 * DJ Mix Web - Audio Engine
 * Core audio processing using HTML5 Audio + Web Audio API
 * Uses <audio> elements for playback (with preservesPitch support)
 * Uses Web Audio API for EQ and mixing
 */

/**
 * FX filter (slot 1) range in Hz. Wide open the lowpass is transparent; the knob
 * sweeps the cutoff down towards FX_FILTER_CLOSED_HZ.
 */
const FX_FILTER_OPEN_HZ = 22050;
const FX_FILTER_CLOSED_HZ = 200;

/**
 * FX flanger (slot 2): a short delay swept by a slow LFO and mixed back with the dry
 * signal. The knob scales the wet mix, the sweep depth, the feedback and the LFO rate;
 * switched off, the wet mix and the feedback go to 0 and only the dry path is heard.
 */
const FX_FLANGER_BASE_DELAY = 0.005;    // s, centre of the sweep (must stay above DEPTH_MAX so the
                                        // delay time never goes negative, which would clamp the sweep)
const FX_FLANGER_DEPTH_MIN = 0.0008;    // s, LFO swing at knob 0
const FX_FLANGER_DEPTH_MAX = 0.0045;    // s, LFO swing at knob 100 (sweeps the delay 0.5 to 9.5 ms)
const FX_FLANGER_WET_MIN = 0.25;        // wet mix at knob 0 (keeps it audible when switched on)
const FX_FLANGER_WET_MAX = 1;           // wet mix at knob 100 (cancels the dry signal at the notches)
const FX_FLANGER_FEEDBACK_MAX = 0.4;    // feedback at knob 100. Kept moderate on purpose: more feedback
                                        // fills the notches (louder but flatter); 0.4 keeps the deepest
                                        // sweep while still adding resonance
const FX_FLANGER_RATE_MIN = 0.25;       // Hz, sweep speed at knob 0
const FX_FLANGER_RATE_MAX = 2;          // Hz, sweep speed at knob 100

/**
 * FX echo (slot 3): a delay with decaying repeats, kept in time with the track (the delay
 * time is derived from the deck BPM, so the repeats land on the beat). The knob scales the
 * wet mix and the feedback; switched off, both go to 0 and only the dry path is heard.
 */
const FX_ECHO_BEATS = 0.75;             // repeat every 3/16 of a bar (a dotted eighth note)
const FX_ECHO_FALLBACK_BPM = 120;       // used while the deck has no detected BPM yet
const FX_ECHO_MAX_DELAY = 2;            // s, delay line length (covers slow tempos)
const FX_ECHO_WET_MIN = 0.3;            // wet mix at knob 0 (switched on there is already one repeat)
const FX_ECHO_WET_MAX = 0.7;            // wet mix at knob 100
const FX_ECHO_FEEDBACK_MIN = 0.15;      // feedback at knob 0 (a single, clearly audible repeat)
const FX_ECHO_FEEDBACK_MAX = 0.55;      // feedback at knob 100, kept below self-oscillation
const FX_ECHO_DAMP_HZ = 250;            // the repeats lose their low end, so a long tail stays tight

/**
 * How long to wait for a blocked AudioContext to report 'running' before giving up.
 * Only relevant on the very first attempt (no user gesture yet), where Chrome may
 * leave resume() pending; a real click resumes in a few tens of milliseconds.
 */
const AUDIO_RESUME_TIMEOUT_MS = 600;
const SAMPLE_LIBRARY = [
    { name: 'Kick', file: 'kick.wav' },
    { name: 'Snare', file: 'snare.wav' },
    { name: 'Clap', file: 'clap.wav' },
    { name: 'Hat', file: 'hat.wav' },
    { name: 'Subdrop', file: 'subdrop.wav' },
    { name: 'Riser', file: 'riser.wav' },
    { name: 'Laser', file: 'laser.wav' },
    { name: 'Stab', file: 'stab.wav' }
];
const SAMPLE_MAX_DURATION_SECONDS = 30;

/**
 * Sample rate of the small mono copy used for BPM detection and waveform generation.
 * The decoded track is 48 kHz stereo float32 (~60-80 MB for a demo-length song), but the
 * only things the UI keeps from it are the waveform (~60 KB) and the beat grid, so it is
 * analyzed through this decimated copy and then dropped.
 */
const ANALYSIS_SAMPLE_RATE = 11025;

class AudioEngine {
    constructor() {
        this.audioContext = null;
        this.masterGain = null;
        this.sampleLibrary = SAMPLE_LIBRARY.map(sample => ({ ...sample }));
        this.sampleBuffers = [];

        // BPM + waveform analysis, kept off the main thread (see getAnalysisWorker)
        this.analysisWorker = undefined;   // undefined: not created yet, null: unavailable
        this.analysisRequestId = 0;
        this.analysisRequests = new Map();

        // Deck states
        this.decks = {
            A: this.createDeckState('A'),
            B: this.createDeckState('B')
        };

        // Mixer state
        this.crossfaderPosition = 0.5;

        // Event emitter
        this.events = Utils.createEventEmitter();

        // Position update loop
        this.positionLoop = null;

        // Sync (master/slave phase-locked loop)
        this.masterDeckId = null;       // 'A' | 'B' | null
        this.PLL_KP = 0.15;             // proportional gain (rate per beat of phase error); τ≈3s
        this.PLL_MAX_CORRECTION = 0.04; // ±4% clamp on rate correction while holding lock
        this.PLL_DEADBAND = 0.002;      // beats; below this, no correction (avoids hunting)
        this.PLL_SLEW_CLAMP = 0.08;     // wider clamp during the capture window after pressing SYNC
        this.PLL_SLEW_MS = 3000;        // duration of the capture window (faster initial pull-in)
        this.PHASE_EMA_ALPHA = 0.3;     // low-pass on measured phase error
        this.MAX_RATE_SLEW = 0.5;       // max playbackRate change per second (ramping)
    }

    /**
     * Create initial deck state
     */
    createDeckState(id) {
        return {
            id,

            // HTML5 Audio element
            audioElement: null,
            mediaSource: null,  // MediaElementAudioSourceNode
            objectUrl: null,    // For cleanup

            // Audio nodes (Web Audio API)
            gainNode: null,
            eqLow: null,
            eqMid: null,
            eqHigh: null,
            analyser: null,

            // FX: slots 1-3 are real effects (filter, flanger, echo); slot 4 only stores state
            fxFilter: null,
            fxFlanger: null,
            fxEcho: null,
            fxBus: null,        // sums the FX chain so far; it is the input of the echo stage
            fxSlots: null,      // { slot: { type, node, value, enabled } }

            // Playback state
            isPlaying: false,
            isPaused: false,
            duration: 0,
            tempo: 1.0,

            // Sync / PLL state
            syncEnabled: false,         // is this deck a slave currently locked?
            syncRole: null,             // 'master' | 'slave' | null
            baseTempo: 1.0,             // user-intended tempo (slider); separate from playbackRate
            syncRatio: 1.0,             // multiplier to match master effective BPM (half/double)
            pllCorrection: 0,           // current PLL output added to the rate
            pllPhaseError: 0,           // EMA-smoothed phase error (beats)
            pllSuspended: false,        // suspend correction during scratch/nudge gestures
            slewUntil: 0,               // timestamp (ms) until which the wider capture clamp applies
            rateTarget: 1.0,            // target playbackRate for the ramp

            // Volume
            volume: 1.0,

            // EQ values (dB)
            eqLowValue: 0,
            eqMidValue: 0,
            eqHighValue: 0,

            // Cue points
            cuePoint: 0,
            hotCues: [null, null, null, null, null, null, null, null],

            // Track info
            trackName: '',
            bpm: 0,

            // Pitch shift in semitones (for independent mode)
            pitchSemitones: 0,
            pitchRatio: 1.0,    // playback-rate multiplier from pitch (independent mode)

            // For linked/independent mode
            preservesPitch: true,

            // Whether a track is loaded and playable. Replaces the old "keep the whole
            // decoded buffer around just to know if there is a track" test.
            hasTrack: false,

            // Sample assigned to each performance pad (sample library index)
            padSampleAssignments: SAMPLE_LIBRARY.map((_, index) => index),

            // Loop state
            loopEnabled: false,
            loopStart: 0,        // En segundos
            loopEnd: 0,          // En segundos
            loopBeats: 4,        // Beats (puede ser fracción: 0.03125 = 1/32)

            // Playback position tracking (extrapolated between coarse media-clock reads)
            positionAnchor: null,
            loopSeekGuardUntil: 0,
            loopTimer: null,

            // Beat grid offset (time of first beat in seconds)
            beatOffset: 0,

            // Beat grid (used for sync phase alignment)
            beatGrid: { bpm: 0, firstBeatTime: 0, confidence: 0 }
        };
    }

    /**
     * Initialize audio context (must be called after user interaction).
     *
     * Chrome does NOT throw when an AudioContext is created without a user
     * gesture: it returns a context in 'suspended' state that renders silence.
     * If init() returned normally in that case, the app would hide the
     * "Click to start" overlay and then playing a deck from MIDI (a MIDI message
     * is not a user gesture) would stay muted with the button looking green.
     * So init() only succeeds when the context is really running.
     */
    async init() {
        // A previous attempt may have already created the context (suspended).
        // Retrying after the click must resume it, never bail out early.
        if (this.audioContext) {
            await this.ensureRunning();
            return;
        }

        this.audioContext = new (window.AudioContext || window.webkitAudioContext)();

        // Create master gain
        this.masterGain = this.audioContext.createGain();
        this.masterGain.connect(this.audioContext.destination);

        // Initialize deck nodes
        for (const deckId of ['A', 'B']) {
            this.initDeckNodes(deckId);
        }

        // Start position update loop
        this.startPositionLoop();

        await this.ensureRunning();
        console.log('Audio Engine initialized (HTML5 Audio mode)');
    }

    /** Load the bundled one-shot samples for the eight performance pads. */
    async loadSamples() {
        const results = await Promise.allSettled(this.sampleLibrary.map(async (sample) => {
            const response = await fetch(`samples/${sample.file}`);
            if (!response.ok) throw new Error(`Could not load ${sample.file}`);
            return this.audioContext.decodeAudioData(await response.arrayBuffer());
        }));

        this.sampleBuffers = results.map((result, index) => {
            if (result.status === 'fulfilled') {
                this.sampleLibrary[index].duration = result.value.duration;
                return result.value;
            }
            console.warn(`Sample ${this.sampleLibrary[index].name} could not be loaded:`, result.reason);
            return null;
        });
    }

    async addSampleFromFile(file) {
        if (!file || !this.audioContext) throw new Error('No se pudo leer el audio.');

        const decoded = await this.audioContext.decodeAudioData(await file.arrayBuffer());
        const frameCount = Math.min(
            decoded.length,
            Math.floor(decoded.sampleRate * SAMPLE_MAX_DURATION_SECONDS)
        );
        const sampleBuffer = frameCount === decoded.length
            ? decoded
            : this.audioContext.createBuffer(decoded.numberOfChannels, frameCount, decoded.sampleRate);

        if (sampleBuffer !== decoded) {
            for (let channel = 0; channel < decoded.numberOfChannels; channel++) {
                sampleBuffer.copyToChannel(decoded.getChannelData(channel).subarray(0, frameCount), channel);
            }
        }

        const name = Utils.getFileNameWithoutExt(file.name);
        const index = this.sampleLibrary.length;
        this.sampleLibrary.push({
            name,
            file: null,
            duration: sampleBuffer.duration,
            custom: true,
            trimmed: decoded.duration > SAMPLE_MAX_DURATION_SECONDS
        });
        this.sampleBuffers.push(sampleBuffer);
        return index;
    }

    removeCustomSample(sampleIndex) {
        const sample = this.sampleLibrary[sampleIndex];
        if (!sample?.custom) return null;

        this.sampleLibrary.splice(sampleIndex, 1);
        this.sampleBuffers.splice(sampleIndex, 1);

        for (const deck of Object.values(this.decks)) {
            deck.padSampleAssignments = deck.padSampleAssignments.map((assignedIndex, padIndex) => {
                if (assignedIndex === sampleIndex) return padIndex;
                return assignedIndex > sampleIndex ? assignedIndex - 1 : assignedIndex;
            });
        }

        this.events.emit('sampleRemoved', sampleIndex, sample);
        return sample;
    }

    /** Play a one-shot through the deck's EQ, FX, volume and crossfader path. */
    playSample(deckId, sampleIndex) {
        const deck = this.decks[deckId];
        const buffer = this.sampleBuffers[sampleIndex];
        if (!deck || !deck.eqLow || !buffer) return false;

        const source = this.audioContext.createBufferSource();
        source.buffer = buffer;
        source.connect(deck.eqLow);
        source.start();
        return true;
    }

    playPad(deckId, padIndex) {
        const deck = this.decks[deckId];
        if (!deck || padIndex < 0 || padIndex >= deck.padSampleAssignments.length) return false;
        return this.playSample(deckId, deck.padSampleAssignments[padIndex]);
    }

    assignSampleToPad(deckId, padIndex, sampleIndex) {
        const deck = this.decks[deckId];
        if (!deck || !this.sampleBuffers[sampleIndex] || padIndex < 0 ||
            padIndex >= deck.padSampleAssignments.length) return false;
        deck.padSampleAssignments[padIndex] = sampleIndex;
        this.events.emit('padSampleAssigned', deckId, padIndex, sampleIndex);
        return true;
    }

    /**
     * Make sure the AudioContext is actually running.
     *
     * resume() only succeeds inside a real user gesture (a click or a keypress;
     * Web MIDI messages do not count), so outside one the context stays
     * 'suspended'. Throwing here is what keeps initAudioContext() waiting for
     * that click with the start overlay visible.
     *
     * Careful: resume() is NOT awaited blindly. While the page has no user
     * gesture Chrome can leave that promise pending forever, and an awaited
     * promise that never settles would hang init() before initAudioContext()
     * attaches the click listener - i.e. the overlay would stop responding.
     * Raced against a timeout, a blocked context reports failure and a real
     * click still resumes instantly (it takes a few tens of ms).
     */
    async ensureRunning() {
        const ctx = this.audioContext;
        if (ctx.state === 'running') return;

        try {
            await Promise.race([
                ctx.resume(),
                new Promise((resolve) => setTimeout(resolve, AUDIO_RESUME_TIMEOUT_MS))
            ]);
        } catch (err) {
            console.info('AudioContext.resume() rejected:', err);
        }

        if (ctx.state !== 'running') {
            throw new Error(`AudioContext is "${ctx.state}" - needs a user gesture`);
        }
    }

    /**
     * Initialize audio nodes for a deck
     */
    initDeckNodes(deckId) {
        const deck = this.decks[deckId];

        // Create audio element
        deck.audioElement = new Audio();
        deck.audioElement.crossOrigin = 'anonymous';

        // Create gain node
        deck.gainNode = this.audioContext.createGain();

        // Create EQ nodes (biquad filters)
        deck.eqLow = this.audioContext.createBiquadFilter();
        deck.eqLow.type = 'lowshelf';
        deck.eqLow.frequency.value = 100;
        deck.eqLow.gain.value = 0;

        deck.eqMid = this.audioContext.createBiquadFilter();
        deck.eqMid.type = 'peaking';
        deck.eqMid.frequency.value = 1000;
        deck.eqMid.Q.value = 1;
        deck.eqMid.gain.value = 0;

        deck.eqHigh = this.audioContext.createBiquadFilter();
        deck.eqHigh.type = 'highshelf';
        deck.eqHigh.frequency.value = 10000;
        deck.eqHigh.gain.value = 0;

        // Create the FX filter (slot 1): a lowpass kept wide open while the FX is off
        deck.fxFilter = this.audioContext.createBiquadFilter();
        deck.fxFilter.type = 'lowpass';
        deck.fxFilter.frequency.value = FX_FILTER_OPEN_HZ;
        deck.fxFilter.Q.value = 0.7;

        // Create the FX flanger (slot 2): the signal keeps a dry path and is also sent
        // through a short delay that a slow LFO sweeps (the delay feeds back into itself).
        deck.fxFlanger = {
            dry: this.audioContext.createGain(),
            delay: this.audioContext.createDelay(0.05),
            wet: this.audioContext.createGain(),
            feedback: this.audioContext.createGain(),
            lfo: this.audioContext.createOscillator(),
            lfoDepth: this.audioContext.createGain()
        };
        deck.fxFlanger.dry.gain.value = 1;                          // the dry path is always open
        deck.fxFlanger.delay.delayTime.value = FX_FLANGER_BASE_DELAY;
        deck.fxFlanger.wet.gain.value = 0;                          // switched off = no wet signal
        deck.fxFlanger.feedback.gain.value = 0;
        deck.fxFlanger.lfo.type = 'sine';
        deck.fxFlanger.lfo.frequency.value = FX_FLANGER_RATE_MIN;
        deck.fxFlanger.lfoDepth.gain.value = FX_FLANGER_DEPTH_MIN;  // LFO swing, in seconds
        deck.fxFlanger.lfo.start();                                 // always running; silent while wet = 0

        // Create the FX echo (slot 3): a delay line with decaying feedback, in time with the
        // deck (the delay time is refreshed from the deck BPM, see refreshDeckEchoTime).
        deck.fxEcho = {
            dry: this.audioContext.createGain(),
            delay: this.audioContext.createDelay(FX_ECHO_MAX_DELAY),
            wet: this.audioContext.createGain(),
            feedback: this.audioContext.createGain(),
            damp: this.audioContext.createBiquadFilter()    // highpass inside the feedback loop
        };
        deck.fxEcho.dry.gain.value = 1;                     // the dry path is always open
        deck.fxEcho.delay.delayTime.value = this.echoDelaySeconds(deck);    // in time with the deck
        deck.fxEcho.wet.gain.value = 0;                     // switched off = no repeats
        deck.fxEcho.feedback.gain.value = 0;
        deck.fxEcho.damp.type = 'highpass';
        deck.fxEcho.damp.frequency.value = FX_ECHO_DAMP_HZ;
        deck.fxEcho.damp.Q.value = 0.7;

        // Bus that sums the filter and the flanger: it is the input of the echo stage, so the
        // echo repeats the whole FX chain instead of just one of its paths
        deck.fxBus = this.audioContext.createGain();
        deck.fxBus.gain.value = 1;

        // FX slot state. Slots without audio nodes only keep their value/enabled state.
        deck.fxSlots = {
            1: { type: 'filter', node: deck.fxFilter, value: 0, enabled: false },
            2: { type: 'flanger', node: deck.fxFlanger.wet, value: 0, enabled: false },
            3: { type: 'echo', node: deck.fxEcho.wet, value: 0, enabled: false },
            4: { type: null, node: null, value: 0, enabled: false }
        };

        // Create analyser for volume metering
        deck.analyser = this.audioContext.createAnalyser();
        deck.analyser.fftSize = 256;

        // Connect chain: eqLow -> eqMid -> eqHigh -> filter -> [dry | flanger] -> fxBus
        //                 -> [dry | echo] -> gain -> analyser -> master
        deck.eqLow.connect(deck.eqMid);
        deck.eqMid.connect(deck.eqHigh);
        deck.eqHigh.connect(deck.fxFilter);
        // Dry path (always open, so the deck is never muted by an FX)
        deck.fxFilter.connect(deck.fxFlanger.dry);
        deck.fxFlanger.dry.connect(deck.fxBus);
        // Flanger path: filter -> delay -> wet -> bus, with the delay feeding back into itself
        deck.fxFilter.connect(deck.fxFlanger.delay);
        deck.fxFlanger.delay.connect(deck.fxFlanger.wet);
        deck.fxFlanger.wet.connect(deck.fxBus);
        deck.fxFlanger.delay.connect(deck.fxFlanger.feedback);
        deck.fxFlanger.feedback.connect(deck.fxFlanger.delay);
        // LFO that sweeps the delay time
        deck.fxFlanger.lfo.connect(deck.fxFlanger.lfoDepth);
        deck.fxFlanger.lfoDepth.connect(deck.fxFlanger.delay.delayTime);
        // Echo path: bus -> delay -> wet -> gain, with the repeats fed back through a highpass
        deck.fxBus.connect(deck.fxEcho.dry);
        deck.fxEcho.dry.connect(deck.gainNode);
        deck.fxBus.connect(deck.fxEcho.delay);
        deck.fxEcho.delay.connect(deck.fxEcho.wet);
        deck.fxEcho.wet.connect(deck.gainNode);
        deck.fxEcho.delay.connect(deck.fxEcho.damp);
        deck.fxEcho.damp.connect(deck.fxEcho.feedback);
        deck.fxEcho.feedback.connect(deck.fxEcho.delay);
        deck.gainNode.connect(deck.analyser);
        deck.analyser.connect(this.masterGain);

        // Setup audio element events
        this.setupAudioElementEvents(deckId);
    }

    /**
     * Setup events for audio element
     */
    setupAudioElementEvents(deckId) {
        const deck = this.decks[deckId];
        const audio = deck.audioElement;

        audio.addEventListener('ended', () => {
            deck.isPlaying = false;
            deck.isPaused = false;
            // Track ended → tear down any sync involving this deck
            if (deck.syncRole) this.clearSync(deckId);
            this.events.emit('trackEnded', deckId);
            this.events.emit('stop', deckId);
        });

        audio.addEventListener('play', () => {
            deck.isPlaying = true;
            deck.isPaused = false;
        });

        audio.addEventListener('pause', () => {
            if (deck.isPlaying) {
                deck.isPaused = true;
            }
        });

        audio.addEventListener('loadedmetadata', () => {
            deck.duration = audio.duration;
        });
    }

    /**
     * Connect audio element to Web Audio API
     */
    connectAudioElement(deckId) {
        const deck = this.decks[deckId];

        // Disconnect existing source if any
        if (deck.mediaSource) {
            try {
                deck.mediaSource.disconnect();
            } catch (e) {}
        }

        // Create new MediaElementSourceNode
        deck.mediaSource = this.audioContext.createMediaElementSource(deck.audioElement);

        // Connect to EQ chain
        deck.mediaSource.connect(deck.eqLow);
    }

    /**
     * Put a deck back to a neutral state: FX off and at 0, EQ flat, loop off, no hot cues.
     * Called on every track load so a new song never inherits the FX/EQ/loop of the previous
     * one — very audible with AutoMix, where the incoming deck kept the old track's effects.
     * Tempo and pitch are left alone on purpose: they belong to the deck's faders, not to the song.
     */
    resetDeckControls(deckId) {
        const deck = this.decks[deckId];
        if (!deck) return;

        // FX slots: knobs back to 0 and every effect switched off
        Object.values(deck.fxSlots || {}).forEach(fxSlot => {
            fxSlot.value = 0;
            fxSlot.enabled = false;
            this.applyDeckFxSlot(deck, fxSlot);
        });

        // EQ back to flat: a killed band would carry over to the new song
        if (deck.eqLow) {
            this.setEQ(deckId, 'low', 0);
            this.setEQ(deckId, 'mid', 0);
            this.setEQ(deckId, 'high', 0);
        }

        // Loop off: loopStart/loopEnd still point at the previous song
        this.clearLoopTimer(deck);
        if (deck.loopEnabled) {
            deck.loopEnabled = false;
            deck.loopStart = 0;
            deck.loopEnd = 0;
            this.events.emit('loopDisabled', deckId);
        }

        // Hot cues belong to the song that is going away
        deck.hotCues = [null, null, null, null, null, null, null, null];

        // One event so the UI puts its knobs, LEDs and pads back to neutral
        this.events.emit('controlsReset', deckId);
    }

    /**
     * Build the small mono copy of a decoded track used for BPM and waveform analysis.
     *
     * The full-rate PCM is 8 bytes per stereo frame (~60 MB for a 2.5 minute song), while
     * everything the deck keeps afterwards is a few tens of KB. Mixing down to mono and
     * averaging blocks of samples (a cheap low-pass) leaves ~12 MB at 11 kHz, and the
     * analysis loops also run 4x fewer iterations.
     *
     * Plain Float32Array on purpose: it is what the analysis worker receives.
     *
     * @param {AudioBuffer} audioBuffer - decoded track (full rate, any channel count)
     * @returns {{samples: Float32Array, sampleRate: number, duration: number}}
     */
    createAnalysisSamples(audioBuffer) {
        const factor = Math.max(1, Math.round(audioBuffer.sampleRate / ANALYSIS_SAMPLE_RATE));
        const frames = Math.max(1, Math.floor(audioBuffer.length / factor));
        const sampleRate = audioBuffer.sampleRate / factor;
        const samples = new Float32Array(frames);
        const channels = [];
        for (let channel = 0; channel < audioBuffer.numberOfChannels; channel++) {
            channels.push(audioBuffer.getChannelData(channel));
        }

        for (let i = 0; i < frames; i++) {
            const base = i * factor;
            let sum = 0;
            for (const data of channels) {
                let block = 0;
                for (let j = 0; j < factor; j++) {
                    block += data[base + j] || 0;
                }
                sum += block / factor;
            }
            samples[i] = sum / channels.length;
        }

        return { samples, sampleRate, duration: samples.length / sampleRate };
    }

    /**
     * Lazily create the analysis worker.
     *
     * Returns null when workers are unavailable or the script could not be loaded, so the
     * caller can fall back to analyzing on the main thread.
     */
    getAnalysisWorker() {
        if (this.analysisWorker !== undefined) return this.analysisWorker;
        if (typeof Worker === 'undefined') {
            this.analysisWorker = null;
            return null;
        }

        const worker = new Worker('js/analysisWorker.js');

        worker.onmessage = (event) => {
            const { id, ok, bpmResult, waveformData, error } = event.data || {};
            const pending = this.analysisRequests.get(id);
            if (!pending) return;
            this.analysisRequests.delete(id);
            if (ok) {
                pending.resolve({ bpmResult, waveformData });
            } else {
                pending.reject(new Error(error || 'Analysis failed'));
            }
        };

        worker.onerror = (event) => {
            // The worker could not even load its scripts (or failed outside the handler):
            // fail every pending request and use the main-thread path from now on.
            worker.terminate();
            if (this.analysisWorker === worker) {
                this.analysisWorker = null;
            }
            const error = new Error((event && event.message) || 'Analysis worker error');
            for (const pending of this.analysisRequests.values()) pending.reject(error);
            this.analysisRequests.clear();
        };

        this.analysisWorker = worker;
        return worker;
    }

    /**
     * Detect the BPM / beat grid and build the waveform for a decoded track.
     *
     * Prefers the worker: the analysis is the only part of a load that used to freeze the
     * UI for a couple hundred milliseconds while the other deck kept playing.
     */
    async analyzeTrack(analysis) {
        const worker = this.getAnalysisWorker();

        if (worker) {
            try {
                return await new Promise((resolve, reject) => {
                    const id = ++this.analysisRequestId;
                    this.analysisRequests.set(id, { resolve, reject });
                    // Copy instead of transfer: the array is small (~12 MB) and keeping the
                    // original lets the main-thread fallback run if the worker dies.
                    worker.postMessage({
                        id,
                        samples: analysis.samples.slice(),
                        sampleRate: analysis.sampleRate,
                        duration: analysis.duration
                    });
                });
            } catch (error) {
                console.warn('Analysis worker failed, using the main thread:', error);
            }
        }

        return this.analyzeOnMainThread(analysis);
    }

    /** Same analysis as the worker, for the fallback path. */
    async analyzeOnMainThread(analysis) {
        const bufferLike = {
            length: analysis.samples.length,
            numberOfChannels: 1,
            sampleRate: analysis.sampleRate,
            duration: analysis.duration,
            getChannelData: () => analysis.samples
        };

        const bpmResult = await new BPMDetector().detect(bufferLike);
        const waveformData = new WaveformGenerator().generate(bufferLike);
        return { bpmResult, waveformData };
    }

    /**
     * Load audio file into a deck
     */
    async loadTrack(deckId, file) {
        const deck = this.decks[deckId];

        // Stop current playback
        this.stop(deckId);

        // The deck is not ready again until the new song is decoded and analyzed
        deck.hasTrack = false;

        // The new song starts clean (no FX, flat EQ, loop off, no hot cues)
        this.resetDeckControls(deckId);

        // Cleanup previous object URL
        if (deck.objectUrl) {
            URL.revokeObjectURL(deck.objectUrl);
        }

        // Create object URL for the file
        deck.objectUrl = URL.createObjectURL(file);

        // Create new audio element (needed to change source)
        const oldAudio = deck.audioElement;

        // If this is the first load, connect to Web Audio API
        if (!deck.mediaSource) {
            this.connectAudioElement(deckId);
        }

        // Set the source
        deck.audioElement.src = deck.objectUrl;

        // Apply current settings
        deck.baseTempo = deck.tempo;
        this.applyPlaybackRate(deckId);
        this.setAudioPreservesPitch(deck.audioElement, deck.preservesPitch);

        // Wait for metadata
        await new Promise((resolve, reject) => {
            const onLoaded = () => {
                deck.audioElement.removeEventListener('loadedmetadata', onLoaded);
                deck.audioElement.removeEventListener('error', onError);
                resolve();
            };
            const onError = (e) => {
                deck.audioElement.removeEventListener('loadedmetadata', onLoaded);
                deck.audioElement.removeEventListener('error', onError);
                reject(e);
            };
            deck.audioElement.addEventListener('loadedmetadata', onLoaded);
            deck.audioElement.addEventListener('error', onError);
            deck.audioElement.load();
        });

        // Store track info
        deck.trackName = Utils.getFileNameWithoutExt(file.name);
        deck.duration = deck.audioElement.duration;
        deck.cuePoint = 0;
        // hot cues were already cleared by resetDeckControls()

        // Decode the file and immediately fold it into the small analysis copy.
        // `decoded` is a local: once the copy exists the full-rate PCM can be collected
        // (nulled explicitly so the analysis below does not run with it still alive).
        const arrayBuffer = await file.arrayBuffer();
        let decoded = await this.audioContext.decodeAudioData(arrayBuffer);
        const analysis = this.createAnalysisSamples(decoded);
        decoded = null;

        let waveformData = null;
        try {
            // BPM, beat grid and waveform: in a worker whenever possible
            const result = await this.analyzeTrack(analysis);
            deck.bpm = result.bpmResult.bpm;
            deck.beatOffset = result.bpmResult.beatOffset;
            deck.beatGrid = result.bpmResult.beatGrid || { bpm: deck.bpm, firstBeatTime: 0, confidence: 0 };
            waveformData = result.waveformData;
        } catch (err) {
            // A failed analysis must not make the track unloadable: no grid, but it plays
            console.warn(`Deck ${deckId}: track analysis failed`, err);
        }

        // A new track invalidates any sync involving this deck
        this.clearSync(deckId);

        // The song is ready: only the waveform and the beat grid survive the analysis
        deck.hasTrack = true;

        // Emit events
        this.events.emit('trackLoaded', deckId, {
            name: deck.trackName,
            duration: deck.duration,
            bpm: deck.bpm,
            beatOffset: deck.beatOffset,
            waveformData
        });

        return {
            name: deck.trackName,
            duration: deck.duration,
            bpm: deck.bpm,
            beatOffset: deck.beatOffset,
            waveformData
        };
    }

    /**
     * Load audio file from a URL/path into a deck
     */
    async loadTrackFromUrl(deckId, url, trackName) {
        const response = await fetch(url);
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}: Failed to fetch audio from ${url}`);
        }
        const blob = await response.blob();
        const fileName = trackName || url.split('/').pop();
        const file = new File([blob], fileName, { type: blob.type || 'audio/mpeg' });
        return await this.loadTrack(deckId, file);
    }

    /**
     * Set preservesPitch on audio element (with vendor prefixes)
     */
    setAudioPreservesPitch(audio, preserve) {
        if ('preservesPitch' in audio) {
            audio.preservesPitch = preserve;
        } else if ('mozPreservesPitch' in audio) {
            audio.mozPreservesPitch = preserve;
        } else if ('webkitPreservesPitch' in audio) {
            audio.webkitPreservesPitch = preserve;
        }
    }

    /**
     * Play a deck
     */
    play(deckId) {
        const deck = this.decks[deckId];
        if (!deck.audioElement.src) return;

        // If already playing, do nothing
        if (deck.isPlaying && !deck.isPaused) return;

        // Resume audio context if suspended
        if (this.audioContext.state === 'suspended') {
            this.audioContext.resume();
        }

        deck.audioElement.play();
        deck.isPlaying = true;
        deck.isPaused = false;
        this.anchorPosition(deckId, deck.audioElement.currentTime || 0);

        // If the master just (re)started, the slave is off-phase → re-capture
        if (deckId === this.masterDeckId) {
            const slaveId = deckId === 'A' ? 'B' : 'A';
            const slave = this.decks[slaveId];
            if (slave.syncEnabled) {
                slave.pllPhaseError = 0;
                if (!slave.isPlaying || slave.isPaused) {
                    this.alignBeatPhasePaused(slaveId, deckId);
                } else {
                    slave.slewUntil = (typeof performance !== 'undefined' ? performance.now() : 0) + this.PLL_SLEW_MS;
                }
            }
        }

        this.updateCrossfaderGains();
        this.events.emit('play', deckId);
    }

    /**
     * Pause a deck
     */
    pause(deckId) {
        const deck = this.decks[deckId];
        if (!deck.isPlaying || deck.isPaused) return;

        deck.audioElement.pause();
        deck.isPaused = true;
        this.anchorPosition(deckId, deck.audioElement.currentTime || 0);
        this.clearLoopTimer(deck);
        this.events.emit('pause', deckId);
    }

    /**
     * Stop a deck (reset to cue point)
     */
    stop(deckId) {
        const deck = this.decks[deckId];

        deck.audioElement.pause();
        deck.audioElement.currentTime = deck.cuePoint;

        deck.isPlaying = false;
        deck.isPaused = false;
        this.anchorPosition(deckId, deck.cuePoint || 0);
        this.clearLoopTimer(deck);

        this.events.emit('stop', deckId);
    }

    /**
     * Get current playback position in seconds
     */
    getPosition(deckId) {
        const deck = this.decks[deckId];
        return deck.audioElement.currentTime || 0;
    }

    /**
     * Seek to a position in seconds
     */
    seek(deckId, position) {
        const deck = this.decks[deckId];
        if (!deck.audioElement.src) return;
        if (!isFinite(position)) return; // Prevent non-finite values

        position = Utils.clamp(position, 0, deck.duration);
        deck.audioElement.currentTime = position;
        this.anchorPosition(deckId, position);

        this.events.emit('seek', deckId, position);
    }

    /**
     * Anchor the extrapolated playback position at a known media time.
     */
    anchorPosition(deckId, position, now = (typeof performance !== 'undefined' ? performance.now() : Date.now())) {
        const deck = this.decks[deckId];
        deck.positionAnchor = { raw: deck.audioElement ? (deck.audioElement.currentTime || 0) : position, at: now, position };
    }

    /**
     * Playback position used for loop timing. The media element's currentTime
     * refreshes coarsely (it can stay still for a couple of frames), so we
     * extrapolate from the last real reading with performance.now() and the
     * live playbackRate. This keeps the wrap on the beat instead of late and
     * stops the loop length from drifting on every pass.
     */
    getPlaybackPosition(deckId, now = (typeof performance !== 'undefined' ? performance.now() : Date.now())) {
        const deck = this.decks[deckId];
        const audio = deck.audioElement;
        if (!audio) return 0;

        const raw = audio.currentTime || 0;
        const anchor = deck.positionAnchor;

        if (!deck.isPlaying || deck.isPaused || !anchor) {
            deck.positionAnchor = { raw, at: now, position: raw };
            return raw;
        }

        const rate = audio.playbackRate || 1;
        let position = anchor.position + Math.max(0, (now - anchor.at) / 1000) * rate;

        if (raw !== anchor.raw) {
            // Ignore a stale pre-seek reading right after a loop wrap.
            const guard = now < deck.loopSeekGuardUntil;
            if (!guard || Math.abs(raw - position) < 0.25) {
                deck.positionAnchor = { raw, at: now, position: raw };
                return raw;
            }
        }

        if (deck.duration && position > deck.duration) position = deck.duration;
        return position;
    }

    clearLoopTimer(deck) {
        if (deck.loopTimer) {
            clearTimeout(deck.loopTimer);
            deck.loopTimer = null;
        }
    }

    /**
     * Wrap the deck to the loop start if playback has reached loopEnd.
     * Carries the sub-frame overshoot into the new pass so the loop keeps its
     * exact beat length instead of drifting on every pass.
     * Returns the new position when wrapped, or null.
     */
    tryLoopWrap(deckId, position, now) {
        const deck = this.decks[deckId];
        if (!deck.loopEnabled || deck.loopEnd <= deck.loopStart) return null;
        if (position < deck.loopEnd) return null;

        const loopLength = deck.loopEnd - deck.loopStart;
        const overshoot = position - deck.loopEnd;
        const carry = overshoot > 0 && overshoot < 0.25 ? (overshoot % loopLength) : 0;
        const newPos = Utils.clamp(deck.loopStart + carry, 0, deck.duration);
        deck.audioElement.currentTime = newPos;
        deck.positionAnchor = {
            raw: deck.audioElement.currentTime || newPos,
            at: now,
            position: newPos
        };
        deck.loopSeekGuardUntil = now + 150;
        return newPos;
    }

    /**
     * Schedule a precise wake-up right before loopEnd. The 30 FPS UI loop is
     * too coarse for a clean wrap (it can land ~30 ms late); this timer fires
     * within a few ms of the beat so the jump cuts as little as possible.
     */
    scheduleLoopWrap(deckId, position, now) {
        const deck = this.decks[deckId];
        this.clearLoopTimer(deck);
        if (!deck.loopEnabled || !deck.isPlaying || deck.isPaused) return;
        if (deck.loopEnd <= deck.loopStart) return;

        const rate = deck.audioElement.playbackRate || 1;
        const msLeft = ((deck.loopEnd - position) / rate) * 1000;
        if (msLeft <= 0 || msLeft > 120) return; // far away: next UI tick will schedule

        deck.loopTimer = setTimeout(() => this.onLoopTimer(deckId), Math.max(0, msLeft - 3));
    }

    onLoopTimer(deckId) {
        const deck = this.decks[deckId];
        deck.loopTimer = null;
        if (!deck.loopEnabled || !deck.isPlaying || deck.isPaused) return;

        const now = (typeof performance !== 'undefined' ? performance.now() : Date.now());
        const position = this.getPlaybackPosition(deckId, now);
        if (this.tryLoopWrap(deckId, position, now) !== null) return;

        if (deck.loopEnd > deck.loopStart) {
            const rate = deck.audioElement.playbackRate || 1;
            const msLeft = ((deck.loopEnd - position) / rate) * 1000;
            if (msLeft > 0 && msLeft < 500) {
                deck.loopTimer = setTimeout(() => this.onLoopTimer(deckId), Math.max(0, msLeft - 1));
            }
        }
    }

    /**
     * Set tempo (user slider intent). Does NOT write playbackRate directly —
     * the rate is composed (tempo × syncRatio × pitch + PLL correction) and
     * ramped smoothly in the position loop to avoid clicks.
     */
    setTempo(deckId, tempo) {
        const deck = this.decks[deckId];
        tempo = Utils.clamp(tempo, 0.5, 1.5);

        deck.tempo = tempo;
        deck.baseTempo = tempo;
        deck.rateTarget = this.composedRate(deckId);

        // While stopped/paused there's no audio, so apply instantly (no click possible)
        if (!deck.isPlaying || deck.isPaused) {
            this.applyPlaybackRate(deckId);
        }

        this.events.emit('tempoChange', deckId, tempo);

        // Keep a tempo-synced echo in time even while the deck is stopped (the position loop
        // takes care of it during playback, where the rate ramps smoothly)
        this.refreshDeckEchoTime(deckId);
    }

    /**
     * Compose the target playback rate from all contributing factors.
     * rate = baseTempo × syncRatio × pitchRatio + (synced ? pllCorrection : 0)
     */
    composedRate(deckId) {
        const deck = this.decks[deckId];
        let rate = deck.baseTempo * deck.syncRatio * deck.pitchRatio;
        if (deck.syncEnabled) rate += deck.pllCorrection;
        return Utils.clamp(rate, 0.25, 4.0);
    }

    /**
     * Write the composed rate to the audio element immediately (no ramp).
     * Used for inaudible contexts (stopped deck, sync ratio change).
     */
    applyPlaybackRate(deckId) {
        const deck = this.decks[deckId];
        if (!deck.audioElement) return;
        const rate = this.composedRate(deckId);
        deck.rateTarget = rate;
        deck.audioElement.playbackRate = rate;
    }

    /**
     * Smoothly move playbackRate toward its composed target, capped per second.
     * Called every frame from the position loop (kills clicks on tempo changes).
     */
    rampRate(deckId, dtSec) {
        const deck = this.decks[deckId];
        if (!deck.audioElement) return;

        const target = this.composedRate(deckId);
        const cur = deck.audioElement.playbackRate;
        const maxStep = this.MAX_RATE_SLEW * dtSec;
        const diff = target - cur;

        if (Math.abs(diff) <= maxStep) {
            if (cur !== target) deck.audioElement.playbackRate = target;
        } else {
            deck.audioElement.playbackRate = cur + Math.sign(diff) * maxStep;
        }
    }

    /**
     * Set volume (0-1)
     */
    setVolume(deckId, volume) {
        const deck = this.decks[deckId];
        deck.volume = Utils.clamp(volume, 0, 1);
        this.updateCrossfaderGains();
        this.events.emit('volumeChange', deckId, volume);
    }

    /**
     * Set EQ band value in dB (-12 to +12)
     */
    setEQ(deckId, band, value) {
        const deck = this.decks[deckId];
        value = Utils.clamp(value, -12, 12);

        switch (band) {
            case 'low':
                deck.eqLowValue = value;
                deck.eqLow.gain.value = value;
                break;
            case 'mid':
                deck.eqMidValue = value;
                deck.eqMid.gain.value = value;
                break;
            case 'high':
                deck.eqHighValue = value;
                deck.eqHigh.gain.value = value;
                break;
        }

        this.events.emit('eqChange', deckId, band, value);
    }

    /**
     * Set the value (0..100) of a deck FX slot
     */
    setDeckFxValue(deckId, slot, value) {
        const fxSlot = this.decks[deckId]?.fxSlots?.[slot];
        if (!fxSlot) return;

        fxSlot.value = Utils.clamp(value, 0, 100);
        this.applyDeckFxSlot(this.decks[deckId], fxSlot);
    }

    /**
     * Switch a deck FX slot on/off (the knob keeps its value for when it is switched back on)
     */
    setDeckFxEnabled(deckId, slot, enabled) {
        const fxSlot = this.decks[deckId]?.fxSlots?.[slot];
        if (!fxSlot) return;

        fxSlot.enabled = !!enabled;
        this.applyDeckFxSlot(this.decks[deckId], fxSlot);
    }

    /**
     * Push the value/enabled state of an FX slot onto its audio nodes.
     * Slots without nodes (effect not implemented yet) only keep the state.
     */
    applyDeckFxSlot(deck, fxSlot) {
        if (!fxSlot.node) return;

        const amount = fxSlot.value / 100;
        const on = fxSlot.enabled;
        // Ramped so dragging the knob (or the button) sweeps instead of stepping
        const ramp = (param, value) => param.setTargetAtTime(value, this.audioContext.currentTime, 0.01);

        if (fxSlot.type === 'filter') {
            // Off or at 0 => wide open (no filtering). On => sweep down exponentially.
            const filterAmount = on ? amount : 0;
            ramp(fxSlot.node.frequency, FX_FILTER_OPEN_HZ * Math.pow(FX_FILTER_CLOSED_HZ / FX_FILTER_OPEN_HZ, filterAmount));
            return;
        }

        if (fxSlot.type === 'flanger') {
            const { wet, feedback, lfo, lfoDepth } = deck.fxFlanger;
            // Switched on, even at 0 the flanger is audible (a slow, shallow sweep); the knob
            // adds wet mix and feedback up to a full "jet"
            ramp(wet.gain, on ? FX_FLANGER_WET_MIN + amount * (FX_FLANGER_WET_MAX - FX_FLANGER_WET_MIN) : 0);
            ramp(feedback.gain, on ? amount * FX_FLANGER_FEEDBACK_MAX : 0);
            ramp(lfoDepth.gain, FX_FLANGER_DEPTH_MIN + amount * (FX_FLANGER_DEPTH_MAX - FX_FLANGER_DEPTH_MIN));
            ramp(lfo.frequency, FX_FLANGER_RATE_MIN + amount * (FX_FLANGER_RATE_MAX - FX_FLANGER_RATE_MIN));
            return;
        }

        if (fxSlot.type === 'echo') {
            const { wet, feedback } = deck.fxEcho;
            // Switched on, even at 0 there is a single repeat; the knob adds wet mix and
            // feedback up to a long tail
            ramp(wet.gain, on ? FX_ECHO_WET_MIN + amount * (FX_ECHO_WET_MAX - FX_ECHO_WET_MIN) : 0);
            ramp(feedback.gain, on ? FX_ECHO_FEEDBACK_MIN + amount * (FX_ECHO_FEEDBACK_MAX - FX_ECHO_FEEDBACK_MIN) : 0);
            // Put the repeats back in time with the deck (the tempo may have changed meanwhile)
            this.refreshDeckEchoTime(deck.id);
        }
    }

    /**
     * Delay time of the echo in real seconds: one FX_ECHO_BEATS fraction of a beat at the
     * deck BPM. The BPM is measured in media time, so the deck playbackRate has to be
     * divided out to get the time the repeats actually take on the speakers.
     */
    echoDelaySeconds(deck) {
        const bpm = this.getGridBpm(deck.id) || FX_ECHO_FALLBACK_BPM;
        // The live playbackRate is what the music is really doing (it already includes the sync
        // and PLL nudges); rateTarget is only the value it is ramping towards.
        const rate = deck.audioElement?.playbackRate || deck.rateTarget || 1;
        return Utils.clamp((60 / bpm) * FX_ECHO_BEATS / (rate > 0 ? rate : 1), 0.02, FX_ECHO_MAX_DELAY);
    }

    /**
     * Keep the echo in time with the deck: the tempo slider, sync and pitch shift all change
     * the playbackRate, so the delay time is refreshed from the position loop while the rate
     * is being ramped. Does nothing while the echo is off, and only writes when the time
     * actually moved (a rewrite would restart the smoothing on every frame).
     */
    refreshDeckEchoTime(deckId) {
        const deck = this.decks[deckId];
        if (!deck?.fxEcho) return;
        if (!deck.fxSlots?.[3]?.enabled) return;

        const delayTime = this.echoDelaySeconds(deck);
        const param = deck.fxEcho.delay.delayTime;
        if (Math.abs(param.value - delayTime) < 0.001) return;

        param.setTargetAtTime(delayTime, this.audioContext.currentTime, 0.02);
    }

    /**
     * Set crossfader position (0 = A, 0.5 = center, 1 = B)
     */
    setCrossfader(position) {
        this.crossfaderPosition = Utils.clamp(position, 0, 1);
        this.updateCrossfaderGains();
        this.events.emit('crossfaderChange', position);
    }

    /**
     * Update deck gains based on crossfader position and individual volumes
     */
    updateCrossfaderGains() {
        const { gainA, gainB } = Utils.crossfadeGains(this.crossfaderPosition);

        this.decks.A.gainNode.gain.value = this.decks.A.volume * gainA;
        this.decks.B.gainNode.gain.value = this.decks.B.volume * gainB;
    }

    /**
     * Set cue point at current position
     */
    setCuePoint(deckId) {
        const deck = this.decks[deckId];
        deck.cuePoint = this.getPosition(deckId);
        this.events.emit('cuePointSet', deckId, deck.cuePoint);
    }

    /**
     * Jump to cue point
     */
    goToCue(deckId) {
        const deck = this.decks[deckId];
        this.seek(deckId, deck.cuePoint);
    }

    /**
     * Set hot cue (1-4)
     */
    setHotCue(deckId, index) {
        const deck = this.decks[deckId];
        if (index < 1 || index > 8) return;

        const position = this.getPosition(deckId);
        deck.hotCues[index - 1] = position;
        this.events.emit('hotCueSet', deckId, index, position);
    }

    /**
     * Jump to hot cue (1-4)
     */
    goToHotCue(deckId, index) {
        const deck = this.decks[deckId];
        if (index < 1 || index > 8) return;

        const position = deck.hotCues[index - 1];
        if (position != null && isFinite(position)) {
            // Hot cue is set, jump to it
            this.seek(deckId, position);
            if (!deck.isPlaying || deck.isPaused) {
                this.play(deckId);
            }
        } else {
            // If not set, set it
            this.setHotCue(deckId, index);
        }
    }

    /**
     * Clear hot cue (1-4)
     */
    clearHotCue(deckId, index) {
        const deck = this.decks[deckId];
        if (index < 1 || index > 8) return;

        deck.hotCues[index - 1] = null;
        this.events.emit('hotCueCleared', deckId, index);
    }

    /**
     * Set pitch preservation mode
     * In linked mode: tempo doesn't affect pitch (preservesPitch = true)
     * In independent mode: tempo affects pitch like vinyl (preservesPitch = false)
     */
    setPreservesPitch(deckId, preserve) {
        const deck = this.decks[deckId];
        deck.preservesPitch = preserve;

        this.setAudioPreservesPitch(deck.audioElement, preserve);

        // pitch shift only contributes to the rate in independent mode
        deck.pitchRatio = preserve ? 1.0 : Math.pow(2, deck.pitchSemitones / 12);
        deck.rateTarget = this.composedRate(deckId);
        if (!deck.isPlaying || deck.isPaused) this.applyPlaybackRate(deckId);

        console.log(`Deck ${deckId}: preservesPitch = ${preserve}`);
    }

    /**
     * Set pitch shift in semitones (-12 to +12)
     * Note: With HTML5 Audio, pitch shift requires changing playbackRate
     * This only works meaningfully in independent mode
     */
    setPitch(deckId, semitones) {
        const deck = this.decks[deckId];
        semitones = Utils.clamp(semitones, -12, 12);
        deck.pitchSemitones = semitones;

        // In independent mode, pitch shift is applied via playbackRate.
        // In linked mode (keylock) it does not affect the rate.
        deck.pitchRatio = deck.preservesPitch ? 1.0 : Math.pow(2, semitones / 12);
        deck.rateTarget = this.composedRate(deckId);
        if (!deck.isPlaying || deck.isPaused) this.applyPlaybackRate(deckId);

        this.events.emit('pitchChange', deckId, semitones);
    }

    // ---- Sync (master/slave phase-locked loop) ----------------------------

    /**
     * Get the BPM used for the beat grid of a deck (grid bpm preferred).
     */
    getGridBpm(deckId) {
        const deck = this.decks[deckId];
        return deck.beatGrid && deck.beatGrid.bpm ? deck.beatGrid.bpm : deck.bpm;
    }

    /**
     * Absolute beat phase of a deck in [0, 1).
     * Uses MEDIA time (currentTime) and the ORIGINAL bpm — phase is a
     * dimensionless fraction, so it is invariant to playbackRate.
     */
    getBeatPhase(deckId) {
        const deck = this.decks[deckId];
        const bpm = this.getGridBpm(deckId);
        if (!bpm) return null;

        const spb = 60 / bpm;                 // media seconds per beat (original tempo)
        const t = this.getPosition(deckId);
        const firstBeat = deck.beatGrid ? deck.beatGrid.firstBeatTime : 0;
        let phase = ((t - firstBeat) / spb) % 1;
        if (phase < 0) phase += 1;
        return phase;
    }

    /**
     * Phase error (master relative to slave), wrapped to (-0.5, 0.5] beats.
     * Positive => slave is behind the master and should speed up.
     */
    getPhaseError(masterId, slaveId) {
        const pm = this.getBeatPhase(masterId);
        const ps = this.getBeatPhase(slaveId);
        if (pm == null || ps == null) return 0;
        let e = pm - ps;
        e -= Math.round(e); // wrap to (-0.5, 0.5]
        return e;
    }

    /**
     * Compute the tempo ratio that matches the slave's effective BPM to the
     * master's, folding by ×2/÷2 to resolve half/double-time mismatches.
     */
    computeSyncRatio(masterId, slaveId) {
        const masterBpm = this.getGridBpm(masterId);
        const slaveBpm = this.getGridBpm(slaveId);
        const masterDeck = this.decks[masterId];
        if (!masterBpm || !slaveBpm) return 1.0;

        const masterEffective = masterBpm * masterDeck.baseTempo * masterDeck.syncRatio;
        let ratio = masterEffective / slaveBpm;

        // Fold into a comfortable band so 70 vs 140 locks correctly
        while (ratio > 1.4) ratio /= 2;
        while (ratio < 0.7) ratio *= 2;

        return Utils.clamp(ratio, 0.25, 4.0);
    }

    /**
     * Toggle persistent master/slave sync on a deck.
     * Pressing SYNC makes this deck the SLAVE of the other (the MASTER); a PLL
     * keeps it locked in tempo and beat phase. Pressing again un-syncs it.
     */
    sync(deckId) {
        const slave = this.decks[deckId];
        const masterId = deckId === 'A' ? 'B' : 'A';
        const master = this.decks[masterId];

        // Toggle off if this deck is already the slave
        if (slave.syncEnabled && slave.syncRole === 'slave') {
            this.clearSync(deckId);
            return;
        }

        // If this deck is currently the master, swap roles (sync to the other)
        if (slave.syncRole === 'master') {
            this.clearSync(deckId);
        }

        // Need a valid beat grid on both decks
        if (!this.getGridBpm(deckId) || !this.getGridBpm(masterId)) {
            this.events.emit('syncFailed', deckId);
            return;
        }

        // Assign roles
        this.masterDeckId = masterId;
        master.syncRole = 'master';
        master.syncEnabled = false;     // master is never PLL-corrected
        slave.syncRole = 'slave';
        slave.syncEnabled = true;
        slave.pllCorrection = 0;
        slave.pllPhaseError = 0;
        slave.pllSuspended = false;

        // Match tempo (half/double aware)
        slave.syncRatio = this.computeSyncRatio(masterId, deckId);
        slave.rateTarget = this.composedRate(deckId);

        if (!slave.isPlaying || slave.isPaused) {
            // Inaudible: hard-align phase and apply tempo instantly
            this.applyPlaybackRate(deckId);
            this.alignBeatPhasePaused(deckId, masterId);
        } else {
            // Playing: never seek. Open a brief capture window so the PLL
            // pulls into phase faster, then settles to the holding clamp.
            slave.slewUntil = (typeof performance !== 'undefined' ? performance.now() : 0) + this.PLL_SLEW_MS;
        }

        this.events.emit('syncChanged', {
            masterId,
            slaveId: deckId,
            ratio: slave.syncRatio,
            enabled: true
        });
    }

    /**
     * Hard-align the slave's beat phase to the master by seeking currentTime.
     * Only safe (inaudible) when the slave is NOT playing.
     */
    alignBeatPhasePaused(slaveId, masterId) {
        const slave = this.decks[slaveId];
        const bpm = this.getGridBpm(slaveId);
        if (!bpm) return;

        const err = this.getPhaseError(masterId, slaveId); // beats
        const spbMedia = 60 / bpm;
        const newPos = this.getPosition(slaveId) + err * spbMedia;

        if (newPos >= 0 && newPos < slave.duration) {
            slave.audioElement.currentTime = newPos;
        }
    }

    /**
     * Clear sync state for a deck (and its partner role if it was master).
     * Freezes the current playback rate so there is no audible jump.
     */
    clearSync(deckId) {
        const deck = this.decks[deckId];
        const wasSlave = deck.syncRole === 'slave';

        // Freeze rate: bake the current matched tempo into baseTempo, drop PLL
        if (wasSlave) {
            const held = deck.baseTempo * deck.syncRatio;
            deck.baseTempo = Utils.clamp(held, 0.5, 1.5);
            deck.tempo = deck.baseTempo;
        }
        deck.syncEnabled = false;
        deck.syncRole = null;
        deck.syncRatio = 1.0;
        deck.pllCorrection = 0;
        deck.pllPhaseError = 0;
        deck.pllSuspended = false;
        deck.slewUntil = 0;
        deck.rateTarget = this.composedRate(deckId);

        // Clear the partner's role too
        const otherId = deckId === 'A' ? 'B' : 'A';
        const other = this.decks[otherId];
        if (this.masterDeckId === deckId || this.masterDeckId === otherId) {
            other.syncEnabled = false;
            other.syncRole = null;
            this.masterDeckId = null;
        }

        this.events.emit('syncChanged', {
            masterId: this.masterDeckId,
            slaveId: deckId,
            ratio: deck.syncRatio,
            enabled: false
        });
    }

    /**
     * PLL: continuously nudge the slave's playbackRate to hold beat phase with
     * the master. Runs once per frame from the position loop.
     */
    updatePLL() {
        const masterId = this.masterDeckId;
        if (!masterId) return;

        const slaveId = masterId === 'A' ? 'B' : 'A';
        const slave = this.decks[slaveId];
        const master = this.decks[masterId];

        if (!slave.syncEnabled || !slave.isPlaying || slave.isPaused || slave.pllSuspended) return;
        // Master not playing → freeze correction (keep matched tempo)
        if (!master.isPlaying || master.isPaused) return;

        // Smooth the measured phase error to reject currentTime read jitter
        const raw = this.getPhaseError(masterId, slaveId);
        slave.pllPhaseError += this.PHASE_EMA_ALPHA * (raw - slave.pllPhaseError);
        const err = slave.pllPhaseError;

        let correction = 0;
        if (Math.abs(err) > this.PLL_DEADBAND) {
            const now = (typeof performance !== 'undefined' ? performance.now() : 0);
            const clamp = now < slave.slewUntil ? this.PLL_SLEW_CLAMP : this.PLL_MAX_CORRECTION;
            correction = Utils.clamp(err * this.PLL_KP, -clamp, clamp);
        }
        slave.pllCorrection = correction;
        // The ramp in the loop will move playbackRate toward the new composed target
        slave.rateTarget = this.composedRate(slaveId);
    }

    /**
     * Toggle loop on/off
     */
    toggleLoop(deckId) {
        const deck = this.decks[deckId];

        if (deck.loopEnabled) {
            // Disable loop
            deck.loopEnabled = false;
            this.clearLoopTimer(deck);
            this.events.emit('loopDisabled', deckId);
        } else {
            // Enable loop at current position
            if (!this.getGridBpm(deckId) || this.getGridBpm(deckId) <= 0) return;

            // Cuantizar al beat más cercano del beat grid
            const currentPos = this.getPlaybackPosition(deckId);
            deck.loopStart = this.quantizeToNearestBeat(deckId, currentPos);

            this.calculateLoopEnd(deckId);
            deck.loopEnabled = true;
            this.events.emit('loopEnabled', deckId, deck.loopStart, deck.loopEnd);
        }
    }

    /**
     * Quantize a time position to the nearest beat of the detected beat grid.
     */
    quantizeToNearestBeat(deckId, time) {
        const deck = this.decks[deckId];
        const bpm = this.getGridBpm(deckId);
        if (!bpm || bpm <= 0) return time;

        // Quantize against the detected beat grid (firstBeatTime offset) so a
        // loop wrap preserves beat phase for a synced deck.
        const secondsPerBeat = 60 / bpm;
        const firstBeat = deck.beatGrid ? deck.beatGrid.firstBeatTime : 0;
        const beatNumber = Math.round((time - firstBeat) / secondsPerBeat);
        let snapped = firstBeat + beatNumber * secondsPerBeat;
        if (snapped < 0) snapped = 0;
        if (deck.duration && snapped > deck.duration) snapped = deck.duration;
        return snapped;
    }

    /**
     * Calculate loop end based on BPM and beats
     */
    calculateLoopEnd(deckId) {
        const deck = this.decks[deckId];
        const bpm = this.getGridBpm(deckId);
        if (!bpm || bpm <= 0) return;

        // seconds per beat = 60 / bpm
        // loop duration = beats * (60 / bpm)
        const secondsPerBeat = 60 / bpm;
        const loopDuration = deck.loopBeats * secondsPerBeat;
        deck.loopEnd = deck.loopStart + loopDuration;

        // Make sure loopEnd doesn't exceed track duration
        if (deck.loopEnd > deck.duration) {
            deck.loopEnd = deck.duration;
        }
    }

    /**
     * Set loop length in beats
     */
    setLoopBeats(deckId, beats) {
        const deck = this.decks[deckId];

        // Clamp to valid range (1/32 to 64)
        beats = Utils.clamp(beats, 0.03125, 64);
        deck.loopBeats = beats;

        // Recalculate loop end if loop is active
        if (deck.loopEnabled) {
            this.calculateLoopEnd(deckId);
            this.events.emit('loopEnabled', deckId, deck.loopStart, deck.loopEnd);
        }

        this.events.emit('loopBeatsChanged', deckId, beats);
    }

    /**
     * Halve the loop length
     */
    halveLoop(deckId) {
        const deck = this.decks[deckId];
        const newBeats = deck.loopBeats / 2;

        // Minimum 1/32 beat
        if (newBeats >= 0.03125) {
            this.setLoopBeats(deckId, newBeats);
        }
    }

    /**
     * Double the loop length
     */
    doubleLoop(deckId) {
        const deck = this.decks[deckId];
        const newBeats = deck.loopBeats * 2;

        // Maximum 64 beats
        if (newBeats <= 64) {
            this.setLoopBeats(deckId, newBeats);
        }
    }

    /**
     * Get volume level from analyser (for metering)
     */
    getVolumeLevel(deckId) {
        const deck = this.decks[deckId];
        if (!deck.analyser) return 0;

        const dataArray = new Uint8Array(deck.analyser.frequencyBinCount);
        deck.analyser.getByteFrequencyData(dataArray);

        // Calculate average
        let sum = 0;
        for (let i = 0; i < dataArray.length; i++) {
            sum += dataArray[i];
        }

        return sum / dataArray.length / 255;
    }

    /**
     * Start position update loop
     */
    startPositionLoop() {
        if (this.positionLoop) return;

        this.positionLoop = Utils.createAnimationLoop((time, deltaTime) => {
            const dtSec = deltaTime / 1000;

            // Phase-locked loop: nudge the slave's correction toward beat lock
            this.updatePLL();

            for (const deckId of ['A', 'B']) {
                const deck = this.decks[deckId];

                // Smoothly ramp playbackRate toward its composed target (no clicks)
                this.rampRate(deckId, dtSec);

                // Keep a tempo-synced echo in time while the rate ramps (no-op while it is off)
                this.refreshDeckEchoTime(deckId);

                if (deck.isPlaying && !deck.isPaused) {
                    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
                    let position = this.getPlaybackPosition(deckId, now);

                    // Loop wrap safeguard (the precise wrap is handled by loopTimer)
                    const wrapped = this.tryLoopWrap(deckId, position, now);
                    if (wrapped !== null) position = wrapped;
                    this.scheduleLoopWrap(deckId, position, now);

                    this.events.emit('positionUpdate', deckId, position, deck.duration);
                }

                // Volume metering
                const level = this.getVolumeLevel(deckId);
                this.events.emit('volumeLevel', deckId, level);
            }
        }, 30); // 30 FPS for UI updates

        this.positionLoop.start();
    }

    /**
     * Stop position update loop
     */
    stopPositionLoop() {
        if (this.positionLoop) {
            this.positionLoop.stop();
            this.positionLoop = null;
        }
    }

    /**
     * Get deck state
     */
    getDeckState(deckId) {
        const deck = this.decks[deckId];
        return {
            isPlaying: deck.isPlaying,
            isPaused: deck.isPaused,
            position: this.getPosition(deckId),
            duration: deck.duration,
            tempo: deck.tempo,
            volume: deck.volume,
            bpm: deck.bpm,
            trackName: deck.trackName,
            cuePoint: deck.cuePoint,
            hotCues: [...deck.hotCues]
        };
    }

    /**
     * Event subscription
     */
    on(event, callback) {
        return this.events.on(event, callback);
    }

    off(event, callback) {
        this.events.off(event, callback);
    }
}

// Export
if (typeof module !== 'undefined' && module.exports) {
    module.exports = AudioEngine;
}
