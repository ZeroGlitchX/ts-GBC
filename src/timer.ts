import type { State } from './saveState.js';

import { IrqSource } from './cpu.js';

const TIMER_PERIODS = [1024, 16, 64, 256] as const;

interface TimerBus {
    requestInterrupt(source: number): void;
}

export class GbTimer {
    private divider = 0;
    private serialData = 0;
    private serialControl = 0;
    private serialMask = 0x81;
    private serialEdges = 0;
    private serialIrqAcknowledged = false;
    private counter = 0;
    private modulo = 0;
    private control = 0;
    private reloadDelay = 0;
    private reloadWindow = 0;

    constructor(private readonly bus: TimerBus) {}

    syncState(s: State) {
        this.divider = s.int(this.divider, 0xffff);
        this.serialData = s.int(this.serialData);
        this.serialControl = s.int(this.serialControl);
        this.serialMask = s.int(this.serialMask);
        this.serialEdges = s.int(this.serialEdges, 16);
        this.serialIrqAcknowledged = s.flag(this.serialIrqAcknowledged);
        this.counter = s.int(this.counter);
        this.modulo = s.int(this.modulo);
        this.control = s.int(this.control, 7);
        this.reloadDelay = s.int(this.reloadDelay, 4);
        this.reloadWindow = s.int(this.reloadWindow, 4);
    }

    // DIV bit 4 (bit 5 at double speed) clocks the APU on its falling edge.
    apuPhase(doubleSpeed: boolean) {
        return (doubleSpeed ? this.divider >> 1 : this.divider) & 0x1fff;
    }

    reset() {
        this.divider = this.counter = this.modulo = this.control = 0;
        this.serialData = this.serialControl = this.serialEdges = 0;
        this.serialIrqAcknowledged = false;
        this.reloadDelay = this.reloadWindow = 0;
    }

    syncFromIo(io: Uint8Array, dividerLow: number, cgb: boolean) {
        this.serialData = io[1];
        this.serialMask = cgb ? 0x83 : 0x81;
        this.serialControl = io[2] & this.serialMask;
        this.serialEdges = 0;
        this.divider = (io[4] << 8) | dividerLow;
        this.counter = io[5];
        this.modulo = io[6];
        this.control = io[7] & 7;
        this.reloadDelay = this.reloadWindow = 0;
    }

    syncIoRegisters(io: Uint8Array) {
        io[1] = this.serialData;
        io[2] = this.serialControl | (0xff ^ this.serialMask);
        io[4] = this.divider >>> 8;
        io[5] = this.counter;
        io[6] = this.modulo;
        io[7] = this.control | 0xf8;
    }

    private get serialPeriod() {
        return (this.serialControl & 2) ? 8 : 256;
    }

    // Advance to the next falling divider edge or reload boundary in CPU T-cycles.
    exec(cycles: number) {
        if (this.serialEdges) {
            // SCK toggles on falling edges of divider bit 7, or bit 2 in CGB fast mode.
            const period = this.serialPeriod;
            const elapsed = (this.divider & (period - 1)) + cycles;
            if (elapsed >= period) this.clockSerial(Math.floor(elapsed / period));
        }
        const period = TIMER_PERIODS[this.control & 3];
        while (cycles > 0) {
            const untilTick = (this.control & 4) ? period - (this.divider & (period - 1)) : Infinity;
            const step = Math.min(cycles, untilTick, this.reloadDelay || Infinity);
            this.divider = (this.divider + step) & 0xffff;
            this.reloadWindow = Math.max(0, this.reloadWindow - step);
            if (this.reloadDelay > 0) {
                this.reloadDelay -= step;
                if (this.reloadDelay === 0) {
                    this.counter = this.modulo;
                    this.reloadWindow = 4;
                    this.bus.requestInterrupt(IrqSource.Timer);
                }
            }
            if (step === untilTick) this.increment();
            cycles -= step;
        }
    }

    // On CGB, acknowledging a pending serial interrupt also clears a second
    // completion during the vector fetch. Only IF is affected, not SB or SC.
    // Compare divider phase here so batching the next clocks cannot move the edge.
    acknowledgeSerial() {
        if (this.serialEdges !== 1) return;
        const period = this.serialPeriod;
        this.serialIrqAcknowledged = period - (this.divider & (period - 1)) <= 4;
    }

    private clockSerial(edges: number) {
        while (edges-- > 0 && this.serialEdges > 0) {
            this.serialEdges--;
            if (this.serialEdges & 1) continue;
            // The disconnected input line is pulled high.
            this.serialData = ((this.serialData << 1) | 1) & 0xff;
            if (this.serialEdges === 0) {
                this.serialControl &= 0x7f;
                if (!this.serialIrqAcknowledged) this.bus.requestInterrupt(IrqSource.Serial);
            }
        }
    }

    private increment() {
        this.counter = (this.counter + 1) & 0xff;
        if (this.counter === 0) this.reloadDelay = 4;
    }

    private timerInput(control: number) {
        return (control & 4) !== 0 && (this.divider & (TIMER_PERIODS[control & 3] >>> 1)) !== 0;
    }

    read(addr: number) {
        switch (addr) {
            case 0xff01: return this.serialData;
            case 0xff02: return this.serialControl | (0xff ^ this.serialMask);
            case 0xff04: return this.divider >>> 8;
            case 0xff05: return this.counter;
            case 0xff06: return this.modulo;
            case 0xff07: return this.control | 0xf8;
            default: return 0xff;
        }
    }

    write(addr: number, value: number) {
        switch (addr) {
            case 0xff01:
                this.serialData = value;
                break;
            case 0xff02:
                this.serialControl = value & this.serialMask;
                this.serialIrqAcknowledged = false;
                // External clock transfers wait for a link partner.
                this.serialEdges = (this.serialControl & 0x81) === 0x81 ? 16 : 0;
                break;
            case 0xff04:
                if (this.serialEdges && (this.divider & ((this.serialControl & 2) ? 4 : 128))) {
                    this.clockSerial(1);
                }
                if (this.timerInput(this.control)) this.increment();
                this.divider = 0;
                break;
            case 0xff05:
                if (this.reloadWindow === 0) {
                    this.counter = value;
                    this.reloadDelay = 0;
                }
                break;
            case 0xff06:
                this.modulo = value;
                if (this.reloadWindow > 0) this.counter = value;
                break;
            case 0xff07: {
                const oldInput = this.timerInput(this.control);
                this.control = value & 7;
                if (oldInput && !this.timerInput(this.control)) this.increment();
                break;
            }
        }
    }
}
