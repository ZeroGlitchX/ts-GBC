import type { State } from '../saveState.js';

import { BaseMapper, type MapperOptions, type MapperState } from './baseMapper.js';

const RTC_MASKS = [0x3f, 0x3f, 0x1f, 0xff, 0xc1];
const HALT = 0x40;
const CARRY = 0x80;

// Battery-backed MBC3 counters run independently of the console clock. Advance
// them on access so a suspended tab or a closed browser costs no emulated ticks.
class Mbc3Clock {
    private readonly registers = new Uint8Array(5);
    private latched: Uint8Array | null = null;
    private lastMs: number;
    private fractionMs = 0;
    private latchValue = 0;
    private initialized = false;
    dirty = false;

    constructor(private readonly now: () => number) {
        this.lastMs = now();
    }

    resetLatch() {
        this.latchValue = 0;
        this.latched = null;
    }

    private advance() {
        const now = this.now();
        const elapsed = Math.max(0, now - this.lastMs);
        this.lastMs = now;
        if (this.registers[4] & HALT) return;

        const total = elapsed + this.fractionMs;
        this.fractionMs = total % 1000;
        let ticks = Math.floor(total / 1000);
        if (!ticks) return;

        ticks = this.addTicks(0, ticks, 60);
        ticks = this.addTicks(1, ticks, 60);
        ticks = this.addTicks(2, ticks, 24);
        const days = this.registers[3] + ((this.registers[4] & 1) << 8) + ticks;
        if (days >= 512) this.registers[4] |= CARRY;
        this.registers[3] = days & 0xff;
        this.registers[4] = (this.registers[4] & CARRY) | ((days >>> 8) & 1);
    }

    private addTicks(index: number, ticks: number, period: number) {
        let value = this.registers[index];
        // Out-of-range writes roll over at the counter's bit width without carry.
        if (value >= period) {
            const untilWrap = RTC_MASKS[index] + 1 - value;
            if (ticks < untilWrap) {
                this.registers[index] = value + ticks;
                return 0;
            }
            ticks -= untilWrap;
            value = 0;
        }
        this.registers[index] = (value + ticks) % period;
        return Math.floor((value + ticks) / period);
    }

    latch(value: number) {
        if (this.latchValue === 0 && value === 1) {
            this.advance();
            this.latched = this.registers.slice();
            if (!this.initialized) this.dirty = true;
        }
        this.latchValue = value;
    }

    read(index: number) {
        if (this.latched) return this.latched[index];
        this.advance();
        if (!this.initialized) this.dirty = true;
        return this.registers[index];
    }

    write(index: number, value: number) {
        this.advance();
        this.registers[index] = value & RTC_MASKS[index];
        if (index === 0) this.fractionMs = 0;
        this.dirty = true;
    }

    syncState(s: State) {
        if (s.saving) this.advance();
        s.block(this.registers);
        this.fractionMs = s.real(this.fractionMs, 0, 1000);
        this.latchValue = s.int(this.latchValue);
        const hasLatch = s.flag(this.latched !== null);
        const latch = this.latched ?? new Uint8Array(5);
        s.block(latch);
        if (s.loading) {
            this.latched = hasLatch ? latch : null;
            // Resume from the saved instant. Only future clock writes persist.
            this.lastMs = this.now();
            this.markSaved();
        }
    }

    serialize() {
        this.advance();
        return JSON.stringify({
            registers: Array.from(this.registers),
            lastMs: this.lastMs,
            fractionMs: this.fractionMs
        });
    }

    restore(data: string) {
        const state = JSON.parse(data);
        if (!Array.isArray(state?.registers) || state.registers.length !== 5 ||
            !RTC_MASKS.every((mask, i) => Number.isInteger(state.registers[i]) &&
                (state.registers[i] & mask) === state.registers[i]) ||
            !Number.isSafeInteger(state.lastMs) || state.lastMs < 0 ||
            !Number.isInteger(state.fractionMs) || state.fractionMs < 0 || state.fractionMs >= 1000) {
            throw new Error('Invalid MBC3 clock data');
        }
        this.registers.set(state.registers);
        this.lastMs = state.lastMs;
        this.fractionMs = state.fractionMs;
        this.markSaved();
        this.resetLatch();
    }

    markSaved() {
        this.initialized = true;
        this.dirty = false;
    }
}

export class Mbc3Mapper extends BaseMapper {
    readonly rtc: Mbc3Clock | null;

    constructor(gameboy: MapperState, options: MapperOptions = {}, now = Date.now) {
        super(gameboy, options);
        this.rtc = this.cartType === 0x0f || this.cartType === 0x10 ? new Mbc3Clock(now) : null;
    }

    getRomAddress(addr: number) {
        if (addr < 0x4000) return addr;
        return this.gameboy.romBank * 0x4000 + (addr & 0x3fff);
    }

    isRamEnabled() {
        return this.gameboy.ramEnabled;
    }

    getActiveRamBank() {
        return this.gameboy.ramBank;
    }

    readCartRam(addr: number) {
        const bank = this.gameboy.ramBank;
        if (bank <= 3) return super.readCartRam(addr);
        if (!this.isRamEnabled() || !this.rtc || bank < 8 || bank > 12) return 0xff;
        return this.rtc.read(bank - 8);
    }

    writeCartRam(addr: number, value: number) {
        const bank = this.gameboy.ramBank;
        if (bank <= 3) return super.writeCartRam(addr, value);
        if (this.isRamEnabled() && this.rtc && bank >= 8 && bank <= 12) {
            this.rtc.write(bank - 8, value);
        }
        // Clock writes have their own dirty flag and storage key.
        return false;
    }

    writeMbc(addr: number, value: number) {
        const gb = this.gameboy;
        if (addr < 0x2000) {
            gb.ramEnabled = (value & 0x0f) === 0x0a;
        } else if (addr < 0x4000) {
            gb.romBank = (value & 0x7f) || 1;
        } else if (addr < 0x6000) {
            gb.ramBank = value;
        } else {
            this.rtc?.latch(value);
        }
    }
}
