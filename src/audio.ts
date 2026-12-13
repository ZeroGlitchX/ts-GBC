import type { AudioSink } from './apu.js';

// Defined only in the portable HTML build.
declare const GB_AUDIO_WORKLET_URL: string;

const QUEUE_BLOCKS = 6;
type Block = Float32Array<ArrayBuffer>;
export type AudioMessage = Block | 'clear';
type AudioWindow = Window & {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
    AudioWorkletNode?: typeof AudioWorkletNode;
};

// Shared by the rendering thread and the ScriptProcessor fallback.
// Each block consists of interleaved left/right pairs.
export class StereoQueue {
    private readonly blocks = new Array<Block | undefined>(QUEUE_BLOCKS);
    private head = 0;
    private size = 0;
    private offset = 0;
    private playing = false;

    constructor(private readonly recycle: (block: Block) => void) {}

    push(block: Block) {
        if (this.size === QUEUE_BLOCKS) this.release();
        this.blocks[(this.head + this.size) % QUEUE_BLOCKS] = block;
        this.size++;
    }

    private release() {
        const block = this.blocks[this.head]!;
        this.blocks[this.head] = undefined;
        this.head = (this.head + 1) % QUEUE_BLOCKS;
        this.size--;
        this.offset = 0;
        this.recycle(block);
    }

    clear() {
        while (this.size) this.release();
        this.playing = false;
    }

    render(left: Float32Array, right?: Float32Array) {
        let i = 0;
        // The emulator produces samples a video frame at a time. Prime about
        // 32 ms on startup or after starvation to absorb scheduling jitter.
        if (this.size >= 3) this.playing = true;
        while (this.playing && this.size && i < left.length) {
            const block = this.blocks[this.head]!;
            while (this.offset < block.length && i < left.length) {
                const l = block[this.offset++], r = block[this.offset++];
                if (right) {
                    left[i] = l;
                    right[i] = r;
                } else {
                    left[i] = (l + r) * 0.5;
                }
                i++;
            }
            if (this.offset === block.length) this.release();
        }
        if (i < left.length) {
            this.playing = false;
            left.fill(0, i);
            right?.fill(0, i);
        }
    }
}

export class BrowserAudio implements AudioSink {
    readonly sampleRate: number;
    private readonly gain: GainNode;
    private readonly spare: Block[];
    private block: Block;
    private offset = 0;
    private worklet?: AudioWorkletNode;
    private fallback?: StereoQueue;
    private scriptNode?: ScriptProcessorNode;

    static create(host: AudioWindow) {
        const Context = host.AudioContext ?? host.webkitAudioContext;
        if (!Context) return;
        try {
            return new BrowserAudio(new Context(), host);
        } catch (error) {
            console.warn('Audio unavailable. Continuing without playback.', error);
        }
    }

    private constructor(private readonly context: AudioContext, private readonly host: AudioWindow) {
        this.sampleRate = context.sampleRate;
        // About 10.7 ms per block, also at 96 or 192 kHz.
        const frames = Math.round(this.sampleRate * 512 / 48000);
        this.block = new Float32Array(frames * 2);
        this.spare = Array.from({ length: QUEUE_BLOCKS }, () => new Float32Array(frames * 2));
        this.gain = context.createGain();
        this.gain.gain.value = 0.5;
        this.gain.connect(context.destination);
        this.installUnlock();
        void this.connect().catch(error => console.warn('Audio playback unavailable.', error));
    }

    // The player's volume knob is downstream of the cartridge's NR50 and NR51.
    setVolume(level: number) {
        if (!Number.isFinite(level)) return;
        const gain = this.gain.gain;
        const now = this.context.currentTime;
        gain.cancelScheduledValues(now);
        gain.setValueAtTime(gain.value, now);
        gain.linearRampToValueAtTime(Math.max(0, Math.min(1, level)), now + 0.01);
    }

    private async connect() {
        const Worklet = this.host.AudioWorkletNode;
        if (this.context.audioWorklet && Worklet) {
            try {
                const url = typeof GB_AUDIO_WORKLET_URL === 'string'
                    ? GB_AUDIO_WORKLET_URL : new URL('./audio-worklet.js', import.meta.url);
                await this.context.audioWorklet.addModule(url);
                const node = new Worklet(this.context, 'gb-audio-processor', {
                    numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2]
                });
                node.port.onmessage = (event: MessageEvent<Block>) => this.spare.push(event.data);
                node.connect(this.gain);
                this.worklet = node;
                return;
            } catch (error) {
                console.warn('AudioWorklet unavailable. Using ScriptProcessor.', error);
            }
        }
        const queue = new StereoQueue(block => this.spare.push(block));
        const node = this.context.createScriptProcessor(1024, 0, 2);
        node.onaudioprocess = ({ outputBuffer }) =>
            queue.render(outputBuffer.getChannelData(0), outputBuffer.getChannelData(1));
        node.connect(this.gain);
        this.scriptNode = node;
        this.fallback = queue;
    }

    private installUnlock() {
        if (this.context.state === 'running') return;
        const unlock = () => this.resume();
        const cleanup = () => {
            if (this.context.state === 'suspended') return;
            this.host.removeEventListener('click', unlock);
            this.host.removeEventListener('keydown', unlock);
            this.context.removeEventListener('statechange', cleanup);
        };
        this.host.addEventListener('click', unlock);
        this.host.addEventListener('keydown', unlock);
        this.context.addEventListener('statechange', cleanup);
    }

    resume() {
        if (this.context.state === 'suspended') void this.context.resume().catch(() => {});
    }

    clear() {
        this.offset = 0;
        this.fallback?.clear();
        this.worklet?.port.postMessage('clear');
    }

    write(left: number, right: number) {
        this.block[this.offset++] = left;
        this.block[this.offset++] = right;
        if (this.offset !== this.block.length) return;
        this.offset = 0;
        // No free block means the consumer is behind. Bound even messages
        // in transit, and never accumulate a backlog before audio unlocks.
        if (this.context.state !== 'running' || (!this.worklet && !this.fallback)) return;
        const next = this.spare.pop();
        if (!next) return;
        const full = this.block;
        this.block = next;
        if (this.worklet) this.worklet.port.postMessage(full, [full.buffer]);
        else this.fallback!.push(full);
    }
}
