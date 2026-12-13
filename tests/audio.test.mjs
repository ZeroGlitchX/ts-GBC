import assert from 'node:assert/strict';
import test from 'node:test';
import { GbApu } from '../dist/apu.js';
import { BrowserAudio, StereoQueue } from '../dist/audio.js';
import { Gameboy } from '../dist/gameboy.js';

const CLOCK = 4194304;

function capture(sampleRate = 48000) {
    const left = [], right = [];
    const apu = new GbApu({
        sampleRate,
        write(l, r) { left.push(l); right.push(r); },
        clear() { left.length = right.length = 0; }
    });
    apu.write(0xff26, 0);
    apu.write(0xff26, 0x80);
    apu.write(0xff24, 0x77);
    return { apu, left, right };
}

function tone(apu, channel) {
    if (channel <= 2) {
        const base = channel === 1 ? 0xff11 : 0xff16;
        apu.write(base, 0x80);
        apu.write(base + 1, 0xf0);
        apu.write(base + 2, 0xd6);
        apu.write(base + 3, 0x86);
    } else if (channel === 3) {
        for (let i = 0; i < 16; i++) apu.write(0xff30 + i, i * 17);
        apu.write(0xff1a, 0x80);
        apu.write(0xff1c, 0x20);
        apu.write(0xff1d, 0xd6);
        apu.write(0xff1e, 0x86);
    } else {
        apu.write(0xff21, 0xf0);
        apu.write(0xff22, 0x35);
        apu.write(0xff23, 0x80);
    }
}

for (let ch = 1; ch <= 4; ch++) {
    test('NR51 routes channel ' + ch + ' independently to left, right, both or neither', () => {
        const bit = 1 << (ch - 1);
        const { apu, left, right } = capture();
        tone(apu, ch);
        for (const route of [bit << 4, bit, 0x11 * bit, 0]) {
            left.length = right.length = 0;
            apu.write(0xff25, route);
            apu.step(32768, 0);
            for (const [samples, mask] of [[left, bit << 4], [right, bit]]) {
                assert.ok(samples.length > 300 && samples.every(Number.isFinite));
                if (route & mask) {
                    // A DC offset alone must not count as audible output.
                    assert.ok(Math.max(...samples) - Math.min(...samples) > 0.1);
                } else assert.ok(samples.every(x => x === 0));
            }
        }
        assert.equal(apu.read(0xff26) & 15, bit);
    });
}

test('NR50 minimum gain is 1/8, VIN is disconnected and power-off silences both sides', () => {
    for (const volume of [0x70, 0x07, 0x42, 0xca]) {
        const { apu, left, right } = capture();
        tone(apu, 1);
        apu.write(0xff24, volume);
        apu.write(0xff25, 0x11);
        apu.step(8192, 0);
        const ratio = (((volume >> 4) & 7) + 1) / ((volume & 7) + 1);
        assert.ok(left.every((x, i) => Math.abs(x - right[i] * ratio) < 1e-10));
        assert.ok(Math.max(...right) > 0);
        apu.write(0xff26, 0);
        assert.equal(apu.read(0xff26), 0x70);
        assert.equal(apu.read(0xff25), 0);
        apu.step(8192, 0);
        assert.ok(left.slice(-90).every(x => x === 0));
        assert.ok(right.slice(-90).every(x => x === 0));
    }
});

test('mixing is additive and sample boundaries are independent of CPU batch size', () => {
    const render = (channels, batch) => {
        const { apu, left } = capture();
        apu.write(0xff25, 0xf0);
        for (const channel of channels) tone(apu, channel);
        for (let t = 0; t < 65536; t += batch) apu.step(batch, t & 8191);
        return left;
    };
    const channels = [1, 2, 3, 4];
    const mixed = render(channels, 65536);
    assert.deepEqual(render(channels, 4), mixed);
    const isolated = channels.map(ch => render([ch], 256));
    assert.ok(mixed.every((sample, i) =>
        Math.abs(sample - isolated.reduce((sum, values) => sum + values[i], 0)) < 1e-10));
});

test('sample count follows the host rate with no accumulated fractional drift', () => {
    for (const sampleRate of [44100, 48000, 96000]) {
        const { apu, left, right } = capture(sampleRate);
        apu.step(CLOCK - 1, 0);
        assert.equal(left.length, sampleRate - 1);
        apu.step(1, 8191);
        assert.equal(right.length, sampleRate);
        apu.reset();
        assert.equal(left.length + right.length, 0);
    }
});

test('CGB PCM is independent of panning and DIV reset clocks length at both speeds', () => {
    for (const speed of [1, 2]) {
        const gb = new Gameboy();
        const rom = new Uint8Array(32768);
        rom[0x143] = 0x80;
        assert.ok(gb.loadRom(rom));
        if (speed === 2) {
            gb.write(0xff4d, 1);
            assert.ok(gb.handleStop());
        }
        gb.write(0xff26, 0);
        gb.write(0xff04, 0);
        gb.write(0xff26, 0x80);
        gb.write(0xff16, 0xff);
        gb.write(0xff17, 0xf0);
        gb.write(0xff18, 0xff);
        gb.write(0xff19, 0xc7);
        gb.cpu.advanceCycles(12 * speed);
        assert.equal(gb.read(0xff76), 0xf0);
        assert.equal(gb.read(0xff25), 0);
        gb.write(0xff04, 0); // Low divider input, no length tick.
        assert.equal(gb.read(0xff26), 0xf2);
        gb.cpu.advanceCycles(4096 * speed);
        gb.write(0xff04, 0);
        assert.equal(gb.read(0xff26), 0xf0);
        assert.equal(gb.read(0xff76), 0);
    }
});

test('the stereo queue bounds backlog, crosses blocks, recycles and clears partial reads', () => {
    const returned = [];
    const queue = new StereoQueue(block => returned.push(block[0]));
    const left = new Float32Array(3), right = new Float32Array(3);
    for (let i = 1; i <= 7; i++) queue.push(Float32Array.of(i, -i, i, -i));
    queue.render(left, right);
    assert.deepEqual([...left], [2, 2, 3]);
    assert.deepEqual([...right], [-2, -2, -3]);
    assert.deepEqual(returned, [1, 2]);
    queue.clear();
    assert.deepEqual(returned, [1, 2, 3, 4, 5, 6, 7]);
    queue.render(left, right);
    assert.deepEqual([...left, ...right], [0, 0, 0, 0, 0, 0]);
    for (let i = 0; i < 3; i++) queue.push(Float32Array.of(1, 0));
    const mono = new Float32Array(5).fill(1);
    queue.render(mono);
    assert.deepEqual([...mono], [0.5, 0.5, 0.5, 0, 0]);
});

test('the compiled worklet recycles transferred blocks and silences a cleared stream', async t => {
    const returned = [];
    let Processor;
    globalThis.AudioWorkletProcessor = class {
        port = { postMessage: (block, transfer) => returned.push(structuredClone(block, { transfer })) };
    };
    globalThis.registerProcessor = (id, ctor) => {
        assert.equal(id, 'gb-audio-processor');
        Processor = ctor;
    };
    t.after(() => {
        delete globalThis.AudioWorkletProcessor;
        delete globalThis.registerProcessor;
    });
    await import('../dist/audio-worklet.js');
    const processor = new Processor();
    for (let i = 0; i < 3; i++) processor.port.onmessage({ data: Float32Array.of(1, -1, 2, -2) });
    const left = new Float32Array(3), right = new Float32Array(3);
    assert.ok(processor.process([], [[left, right]]));
    assert.deepEqual([...left, ...right], [1, 2, 1, -1, -2, -1]);
    assert.equal(returned.length, 1);
    processor.port.onmessage({ data: 'clear' });
    assert.equal(returned.length, 3);
    processor.process([], [[left, right]]);
    assert.deepEqual([...left, ...right], [0, 0, 0, 0, 0, 0]);
});

test('the fallback respects the device rate and drops paused or suspended audio', () => {
    let process;
    const context = {
        state: 'running', sampleRate: 48000,
        createGain: () => ({ gain: {}, connect() {} }),
        createScriptProcessor: () => ({
            connect() {},
            set onaudioprocess(fn) { process = fn; }
        })
    };
    const audio = BrowserAudio.create({ AudioContext: class { constructor() { return context; } } });
    assert.equal(audio.sampleRate, 48000);
    const write = () => {
        for (let i = 0; i < 1536; i++) audio.write(0.25, -0.5);
    };
    const read = () => {
        const outputs = [new Float32Array(128), new Float32Array(128)];
        process({ outputBuffer: { getChannelData: i => outputs[i] } });
        return outputs.map(samples => samples[0]);
    };
    write();
    assert.deepEqual(read(), [0.25, -0.5]);
    audio.clear();
    assert.deepEqual(read(), [0, 0]);
    context.state = 'suspended';
    write();
    context.state = 'running';
    assert.deepEqual(read(), [0, 0]);
});
