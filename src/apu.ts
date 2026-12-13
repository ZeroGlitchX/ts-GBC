import type { State } from './saveState.js';

// The APU runs in LCD dots (4,194,304 Hz), including in CGB double speed.
const CLOCK = 4194304;
const FRAME_PERIOD = 8192;
const DUTY = [0b00000001, 0b10000001, 0b10000111, 0b01111110];
const READ_MASK = [
    0x80, 0x3f, 0x00, 0xff, 0xbf, 0xff, 0x3f, 0x00, 0xff, 0xbf,
    0x7f, 0xff, 0x9f, 0xff, 0xbf, 0xff, 0xff, 0x00, 0x00, 0xbf, 0x00, 0x00
];

export interface AudioSink {
    readonly sampleRate: number;
    write(left: number, right: number): void;
    clear(): void;
}

class Channel {
    enabled = false;
    dac = false;
    length = 0;
    lengthEnabled = false;
    timer = 0;

    syncState(s: State) {
        this.enabled = s.flag(this.enabled);
        this.dac = s.flag(this.dac);
        this.length = s.int(this.length, 256);
        this.lengthEnabled = s.flag(this.lengthEnabled);
        this.timer = s.int(this.timer, 0x100000);
    }

    setDac(enabled: boolean) {
        this.dac = enabled;
        if (!enabled) this.enabled = false;
    }

    clockLength() {
        if (this.lengthEnabled && this.length && --this.length === 0) this.enabled = false;
    }

    // Enabling length or reloading a spent counter between length clocks
    // can consume a tick immediately, even if the DAC is off.
    control(value: number, extraClock: boolean, limit = 64) {
        const previous = this.lengthEnabled;
        this.lengthEnabled = (value & 0x40) !== 0;
        if (extraClock && !previous) this.clockLength();
        if (!(value & 0x80)) return false;
        if (this.length === 0) {
            this.length = limit;
            if (extraClock) this.clockLength();
        }
        this.enabled = this.dac;
        return true;
    }
}

class EnvelopeChannel extends Channel {
    volume = 0;
    private settings = 0;
    private envelopeTimer = 0;

    override syncState(s: State) {
        super.syncState(s);
        this.volume = s.int(this.volume, 15);
        this.settings = s.int(this.settings);
        this.envelopeTimer = s.int(this.envelopeTimer, 9);
    }

    setEnvelope(value: number) {
        this.settings = value;
        this.setDac((value & 0xf8) !== 0);
    }

    triggerEnvelope(nextStep: number) {
        this.volume = this.settings >> 4;
        this.envelopeTimer = ((this.settings & 7) || 8) + (nextStep === 7 ? 1 : 0);
    }

    clockEnvelope() {
        if (!this.enabled || !this.envelopeTimer || --this.envelopeTimer) return;
        const pace = this.settings & 7;
        this.envelopeTimer = pace || 8;
        if (!pace) return;
        const next = this.volume + ((this.settings & 8) ? 1 : -1);
        if (next >= 0 && next <= 15) this.volume = next;
        else this.envelopeTimer = 0;
    }
}

class Pulse extends EnvelopeChannel {
    frequency = 0;
    duty = 0;
    private position = 0;
    private high = false;

    override syncState(s: State) {
        super.syncState(s);
        this.frequency = s.int(this.frequency, 2047);
        this.duty = s.int(this.duty, 3);
        this.position = s.int(this.position, 7);
        this.high = s.flag(this.high);
    }

    trigger(nextStep: number, wasPlaying: boolean, phase: number) {
        this.triggerEnvelope(nextStep);
        // Startup costs two extra pulse ticks, one when restarting.
        // Duty advances on a 1 MHz clock aligned to APU power-up. In CGB
        // double speed a trigger can land halfway between two ticks.
        this.timer = (2048 - this.frequency) * 4 + (wasPlaying ? 4 : 8) + ((-phase) & 3);
    }

    advance(dots: number) {
        if (!this.enabled) return;
        this.timer -= dots;
        while (this.timer <= 0) {
            this.timer += (2048 - this.frequency) * 4;
            this.position = (this.position + 1) & 7;
            this.high = (DUTY[this.duty] & (0x80 >> this.position)) !== 0;
        }
    }

    sample() {
        return this.enabled && this.high ? this.volume : 0;
    }
}

class Wave extends Channel {
    frequency = 0;
    level = 0;
    private position = 0;
    private buffer = 0;
    private accessWindow = 0;

    constructor(readonly ram: Uint8Array, readonly cgb: boolean) {
        super();
    }

    override syncState(s: State) {
        super.syncState(s);
        this.frequency = s.int(this.frequency, 2047);
        this.level = s.int(this.level, 3);
        this.position = s.int(this.position, 31);
        this.buffer = s.int(this.buffer);
        this.accessWindow = s.int(this.accessWindow, 2, -8192);
    }

    address(addr: number) {
        if (!this.enabled) return addr & 15;
        return this.cgb || this.accessWindow > 0 ? this.position >> 1 : -1;
    }

    trigger(wasPlaying: boolean) {
        // On DMG a retrigger coincident with a fetch copies the addressed
        // byte (or the aligned four-byte group) to the start of wave RAM.
        if (!this.cgb && wasPlaying && this.timer === 2) {
            const index = ((this.position + 1) & 31) >> 1;
            if (index < 4) this.ram[0] = this.ram[index];
            else this.ram.copyWithin(0, index & ~3, (index & ~3) + 4);
        }
        this.position = this.accessWindow = 0;
        this.timer = (2048 - this.frequency) * 2 + 6;
    }

    advance(dots: number) {
        if (!this.enabled) return;
        this.accessWindow -= dots;
        this.timer -= dots;
        while (this.timer <= 0) {
            this.accessWindow = 2 + this.timer;
            this.timer += (2048 - this.frequency) * 2;
            this.position = (this.position + 1) & 31;
            const byte = this.ram[this.position >> 1];
            this.buffer = (this.position & 1) ? byte & 15 : byte >> 4;
        }
    }

    sample() {
        return this.enabled && this.level ? this.buffer >> (this.level - 1) : 0;
    }
}

class Noise extends EnvelopeChannel {
    private lfsr = 0x7fff;
    private narrow = false;
    private period = 8;

    override syncState(s: State) {
        super.syncState(s);
        this.lfsr = s.int(this.lfsr, 0x7fff);
        this.narrow = s.flag(this.narrow);
        this.period = s.int(this.period, 0x100000);
    }

    configure(value: number) {
        const shift = value >> 4;
        this.period = shift >= 14 ? 0 : (((value & 7) * 16 || 8) << shift);
        this.narrow = (value & 8) !== 0;
    }

    trigger(nextStep: number, phase: number) {
        this.triggerEnvelope(nextStep);
        this.lfsr = 0x7fff;
        // The first shift occurs on the leading edge of the noise divider.
        // Subsequent shifts use the full period.
        this.timer = this.period / 2 + 8 + ((-phase) & 3);
    }

    advance(dots: number) {
        if (!this.enabled || !this.period) return;
        this.timer -= dots;
        while (this.timer <= 0) {
            this.timer += this.period;
            const feedback = (this.lfsr ^ (this.lfsr >> 1)) & 1;
            this.lfsr = (this.lfsr >> 1) | (feedback << 14);
            if (this.narrow) this.lfsr = (this.lfsr & ~0x40) | (feedback << 6);
        }
    }

    sample() {
        return this.enabled && !(this.lfsr & 1) ? this.volume : 0;
    }
}

export class GbApu {
    private readonly registers = new Uint8Array(READ_MASK.length);
    private readonly waveRam = new Uint8Array(16);
    private cgb = false;
    private powered = false;
    private ch1 = new Pulse();
    private ch2 = new Pulse();
    private ch3 = new Wave(this.waveRam, false);
    private ch4 = new Noise();
    private nextStep = 0;
    private channelPhase = 0;
    private sweepTimer = 0;
    private sweepShadow = 0;
    private sweepNegated = false;
    private samplePhase = 0;
    private capacitorL = 0;
    private capacitorR = 0;
    private charge = 0;

    constructor(private readonly sink?: AudioSink) {
        this.reset();
    }

    syncState(s: State) {
        s.block(this.registers);
        s.block(this.waveRam);
        this.powered = s.flag(this.powered);
        this.nextStep = s.int(this.nextStep, 7, -1);
        this.channelPhase = s.int(this.channelPhase, 3);
        this.sweepTimer = s.int(this.sweepTimer, 8);
        this.sweepShadow = s.int(this.sweepShadow, 2047);
        this.sweepNegated = s.flag(this.sweepNegated);
        this.samplePhase = s.int(this.samplePhase, CLOCK - 1);
        this.capacitorL = s.real(this.capacitorL, -2, 2);
        this.capacitorR = s.real(this.capacitorR, -2, 2);
        // Preserve the current host's sample rate, filter coefficient and sink.
        this.ch1.syncState(s);
        this.ch2.syncState(s);
        this.ch3.syncState(s);
        this.ch4.syncState(s);
    }

    reset(cgb = false, bootRom = false) {
        this.cgb = cgb;
        this.powerOff(false);
        this.waveRam.fill(0);
        this.samplePhase = 0;
        this.capacitorL = this.capacitorR = 0;
        this.charge = Math.pow(cgb ? 0.998943 : 0.999958, CLOCK / (this.sink?.sampleRate ?? 44100));
        this.sink?.clear();
        if (!bootRom) {
            // Post-boot register values and the remaining first pulse channel.
            this.powered = true;
            this.write(0xff11, 0x80);
            this.write(0xff12, 0xf3);
            this.write(0xff24, 0x77);
            this.write(0xff25, 0xf3);
            this.ch1.enabled = true;
            this.ch1.timer = 8192;
        }
    }

    private powerOff(keepLengths: boolean) {
        this.powered = false;
        this.registers.fill(0);
        this.nextStep = this.sweepTimer = this.sweepShadow = 0;
        this.channelPhase = 0;
        this.sweepNegated = false;
        const pulse1 = new Pulse(), pulse2 = new Pulse();
        const wave = new Wave(this.waveRam, this.cgb), noise = new Noise();
        if (keepLengths) {
            pulse1.length = this.ch1.length;
            pulse2.length = this.ch2.length;
            wave.length = this.ch3.length;
            noise.length = this.ch4.length;
        }
        this.ch1 = pulse1;
        this.ch2 = pulse2;
        this.ch3 = wave;
        this.ch4 = noise;
    }

    // The host supplies the divider phase at the start of this interval.
    // Split long advances at sequencer and sample boundaries, including DMA.
    step(dots: number, dividerPhase: number) {
        const rate = this.sink?.sampleRate ?? 0;
        if (this.powered) this.channelPhase = (this.channelPhase + dots) & 3;
        while (dots > 0) {
            let elapsed = Math.min(dots, FRAME_PERIOD - dividerPhase);
            if (this.samplePhase + elapsed * rate >= CLOCK) {
                elapsed = Math.ceil((CLOCK - this.samplePhase) / rate);
            }
            if (this.powered) {
                this.ch1.advance(elapsed);
                this.ch2.advance(elapsed);
                this.ch3.advance(elapsed);
                this.ch4.advance(elapsed);
            }
            dots -= elapsed;
            dividerPhase += elapsed;
            if (dividerPhase === FRAME_PERIOD) {
                dividerPhase = 0;
                this.clockSequencer();
            }
            this.samplePhase += elapsed * rate;
            if (this.samplePhase >= CLOCK) {
                this.samplePhase -= CLOCK;
                this.output();
            }
        }
    }

    clockSequencer() {
        if (!this.powered) return;
        if (!(this.nextStep & 1)) {
            this.ch1.clockLength();
            this.ch2.clockLength();
            this.ch3.clockLength();
            this.ch4.clockLength();
        }
        if ((this.nextStep & 3) === 2) this.clockSweep();
        if (this.nextStep === 7) {
            this.ch1.clockEnvelope();
            this.ch2.clockEnvelope();
            this.ch4.clockEnvelope();
        }
        this.nextStep = (this.nextStep + 1) & 7;
    }

    private calculateSweep() {
        const control = this.registers[0];
        const delta = this.sweepShadow >> (control & 7);
        if (control & 8) {
            this.sweepNegated = true;
            return this.sweepShadow - delta;
        }
        const result = this.sweepShadow + delta;
        if (result > 2047) this.ch1.enabled = false;
        return result;
    }

    private clockSweep() {
        if (!this.sweepTimer || --this.sweepTimer) return;
        const control = this.registers[0];
        const pace = (control >> 4) & 7;
        this.sweepTimer = pace || 8;
        if (!pace) return;
        const result = this.calculateSweep();
        if (result <= 2047 && (control & 7)) {
            this.sweepShadow = this.ch1.frequency = result;
            this.calculateSweep(); // The second overflow check does not update the frequency.
        }
    }

    private output() {
        // Digital 0 maps to +1, 15 to -1. A disabled DAC is disconnected.
        const a = this.ch1.dac ? 15 - 2 * this.ch1.sample() : 0;
        const b = this.ch2.dac ? 15 - 2 * this.ch2.sample() : 0;
        const c = this.ch3.dac ? 15 - 2 * this.ch3.sample() : 0;
        const d = this.ch4.dac ? 15 - 2 * this.ch4.sample() : 0;
        const routing = this.registers[0x15];
        const volume = this.registers[0x14];
        // Four DACs, eight master volume steps per terminal. VIN has no source.
        const left = ((routing & 0x10 ? a : 0) + (routing & 0x20 ? b : 0) +
            (routing & 0x40 ? c : 0) + (routing & 0x80 ? d : 0)) * (((volume >> 4) & 7) + 1) / 480;
        const right = ((routing & 1 ? a : 0) + (routing & 2 ? b : 0) +
            (routing & 4 ? c : 0) + (routing & 8 ? d : 0)) * ((volume & 7) + 1) / 480;

        // Separate high-pass filters remove the DC offset of each terminal.
        if (!(routing & 0xf0) || !(a || b || c || d)) this.capacitorL = 0;
        if (!(routing & 0x0f) || !(a || b || c || d)) this.capacitorR = 0;
        const outL = left - this.capacitorL;
        const outR = right - this.capacitorR;
        this.capacitorL = left - outL * this.charge;
        this.capacitorR = right - outR * this.charge;
        this.sink!.write(outL, outR);
    }

    read(addr: number) {
        if (addr >= 0xff30 && addr <= 0xff3f) {
            const index = this.ch3.address(addr);
            return index < 0 ? 0xff : this.waveRam[index];
        }
        if (addr === 0xff26) {
            return 0x70 | (this.powered ? 0x80 : 0) | (this.ch1.enabled ? 1 : 0) |
                (this.ch2.enabled ? 2 : 0) | (this.ch3.enabled ? 4 : 0) | (this.ch4.enabled ? 8 : 0);
        }
        if (this.cgb && addr === 0xff76) return this.ch1.sample() | (this.ch2.sample() << 4);
        if (this.cgb && addr === 0xff77) return this.ch3.sample() | (this.ch4.sample() << 4);
        const index = addr - 0xff10;
        if (index < 0 || index >= READ_MASK.length) return 0xff;
        return this.registers[index] | READ_MASK[index];
    }

    write(addr: number, value: number, dividerPhase = 0) {
        if (addr >= 0xff30 && addr <= 0xff3f) {
            const index = this.ch3.address(addr);
            if (index >= 0) this.waveRam[index] = value;
            return;
        }
        if (addr === 0xff26) {
            if (value & 0x80) {
                // A high DIV-APU input at power-up skips the first falling edge.
                if (!this.powered) this.nextStep = (dividerPhase & 0x1000) ? -1 : 0;
                this.powered = true;
            }
            else if (this.powered) this.powerOff(!this.cgb);
            return;
        }
        if (addr < 0xff10 || addr > 0xff25) return;
        if (!this.powered) {
            // Only DMG accepts length writes with the sound circuit powered off.
            if (this.cgb) return;
            if (addr === 0xff11 || addr === 0xff16 || addr === 0xff20) value &= 0x3f;
            else if (addr !== 0xff1b) return;
        }
        const extraClock = (this.nextStep & 1) !== 0;
        const pulse = addr < 0xff16 ? this.ch1 : this.ch2;
        this.registers[addr - 0xff10] = value;
        switch (addr) {
            case 0xff10:
                if (this.sweepNegated && !(value & 8)) this.ch1.enabled = false;
                break;
            case 0xff11:
            case 0xff16:
                pulse.duty = value >> 6;
                pulse.length = 64 - (value & 63);
                break;
            case 0xff12:
            case 0xff17:
                pulse.setEnvelope(value);
                break;
            case 0xff13:
            case 0xff18:
                pulse.frequency = (pulse.frequency & 0x700) | value;
                break;
            case 0xff14:
            case 0xff19: {
                const wasPlaying = pulse.enabled;
                pulse.frequency = (pulse.frequency & 255) | ((value & 7) << 8);
                if (pulse.control(value, extraClock)) {
                    pulse.trigger(this.nextStep, wasPlaying, this.channelPhase);
                    if (pulse === this.ch1) {
                        const control = this.registers[0];
                        this.sweepShadow = pulse.frequency;
                        this.sweepNegated = false;
                        this.sweepTimer = control & 0x77 ? ((control >> 4) & 7) || 8 : 0;
                        if (control & 7) this.calculateSweep();
                    }
                }
                break;
            }
            case 0xff1a:
                this.ch3.setDac((value & 0x80) !== 0);
                break;
            case 0xff1b:
                this.ch3.length = 256 - value;
                break;
            case 0xff1c:
                this.ch3.level = (value >> 5) & 3;
                break;
            case 0xff1d:
                this.ch3.frequency = (this.ch3.frequency & 0x700) | value;
                break;
            case 0xff1e: {
                const wasPlaying = this.ch3.enabled;
                this.ch3.frequency = (this.ch3.frequency & 255) | ((value & 7) << 8);
                if (this.ch3.control(value, extraClock, 256)) this.ch3.trigger(wasPlaying);
                break;
            }
            case 0xff20:
                this.ch4.length = 64 - (value & 63);
                break;
            case 0xff21:
                this.ch4.setEnvelope(value);
                break;
            case 0xff22:
                this.ch4.configure(value);
                break;
            case 0xff23:
                if (this.ch4.control(value, extraClock)) this.ch4.trigger(this.nextStep, this.channelPhase);
                break;
        }
    }
}
