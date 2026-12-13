import { StereoQueue, type AudioMessage } from './audio.js';

// The DOM lib describes the page side of Web Audio, not the worklet global.
declare class AudioWorkletProcessor {
    readonly port: MessagePort;
    process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

class GbAudioProcessor extends AudioWorkletProcessor {
    private readonly queue = new StereoQueue(block => this.port.postMessage(block, [block.buffer]));

    constructor() {
        super();
        this.port.onmessage = ({ data }: MessageEvent<AudioMessage>) => {
            if (data === 'clear') this.queue.clear();
            else this.queue.push(data);
        };
    }

    process(_inputs: Float32Array[][], outputs: Float32Array[][]) {
        const output = outputs[0];
        if (output?.length) this.queue.render(output[0], output[1]);
        return true;
    }
}

registerProcessor('gb-audio-processor', GbAudioProcessor);
