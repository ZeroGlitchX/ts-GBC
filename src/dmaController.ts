import type { State } from './saveState.js';

import { PpuMode, SCREEN_HEIGHT } from './ppu.js';

interface DmaBus {
    readonly cpu: { halted: boolean; advanceCycles(tCycles: number): void };
    readonly ppu: { mode: number; scanline: number };
    readonly doubleSpeed: boolean;
    readonly colorHardware: boolean;
    readDma(addr: number): number;
    writeDma(addr: number, value: number): void;
}

const OAM_LENGTH = 160;
const VRAM_BLOCK_SIZE = 16;

export class GbDmaController {
    private oamPage = 0xff;
    private oamSource = 0;
    private oamIndex = OAM_LENGTH;
    private oamReadBuffer = 0;
    private oamStartDelay = 0;
    private oamCycleRemainder = 0;

    private vramSource = 0;
    private vramDest = 0;
    private blocksLeft = 0;
    private hblankDma = false;
    private hblankUsed = false;
    private transferring = false;

    constructor(private readonly bus: DmaBus) {}

    syncState(s: State) {
        this.oamPage = s.int(this.oamPage);
        this.oamSource = s.int(this.oamSource, 0xffff);
        this.oamIndex = s.int(this.oamIndex, OAM_LENGTH);
        this.oamReadBuffer = s.int(this.oamReadBuffer);
        this.oamStartDelay = s.int(this.oamStartDelay, 2);
        this.oamCycleRemainder = s.int(this.oamCycleRemainder, 3);
        this.vramSource = s.int(this.vramSource, 0xffff);
        this.vramDest = s.int(this.vramDest, 0x1fff);
        this.blocksLeft = s.int(this.blocksLeft, 128);
        this.hblankDma = s.flag(this.hblankDma);
        this.hblankUsed = s.flag(this.hblankUsed);
    }

    reset() {
        this.oamPage = 0xff;
        this.oamSource = 0;
        this.oamIndex = OAM_LENGTH;
        this.oamStartDelay = this.oamCycleRemainder = 0;
        this.vramSource = this.vramDest = this.blocksLeft = 0;
        this.hblankDma = this.hblankUsed = this.transferring = false;
    }

    startOamDma(value: number) {
        this.oamPage = value & 0xff;
        if (!this.isOamDmaActive()) this.oamCycleRemainder = 0;
        this.oamStartDelay = 2;
    }

    readOamDma() {
        return this.oamPage;
    }

    isOamDmaRunning() {
        return this.oamIndex < OAM_LENGTH;
    }

    isOamDmaActive() {
        return this.oamStartDelay > 0 || this.isOamDmaRunning();
    }

    exec(cycles: number) {
        if (!this.isOamDmaActive()) return;
        this.oamCycleRemainder += cycles;
        while (this.oamCycleRemainder >= 4) {
            this.oamCycleRemainder -= 4;
            // A restart leaves the old transfer on the bus until the new source takes over.
            if (this.oamStartDelay > 0 && --this.oamStartDelay === 0) {
                let page = this.oamPage;
                if (!this.bus.colorHardware && page >= 0xe0) page -= 0x20;
                this.oamSource = page << 8;
                this.oamIndex = 0;
            } else if (this.isOamDmaRunning()) {
                this.bus.writeDma(0xfe00 + this.oamIndex, this.oamReadBuffer);
                this.oamIndex++;
            }
            if (this.isOamDmaRunning()) {
                this.oamReadBuffer = this.bus.readDma(this.oamSource + this.oamIndex);
            }
        }
    }

    getConflictReadValue(addr: number) {
        if (!this.isOamDmaRunning()) return null;
        if (this.bus.colorHardware) {
            const src = this.oamSource;
            if (src < 0x8000 && addr < 0x8000) return 0xff;
            if (src >= 0x8000 && src < 0xa000 && addr >= 0x8000 && addr < 0xa000) return 0xff;
            if (src >= 0xa000 && src < 0xfe00 && addr >= 0xa000 && addr < 0xfe00) return 0xff;
        } else {
            if (addr >= 0xfe00 && addr < 0xfea0) return 0xff;
            if (addr >= this.oamSource && addr < this.oamSource + OAM_LENGTH) return 0xff;
        }
        return null;
    }

    readCgb(addr: number) {
        if (addr !== 0xff55) return 0xff; // HDMA1–4 are write-only.
        return ((this.blocksLeft - 1) & 0x7f) | (this.hblankDma ? 0 : 0x80);
    }

    writeCgb(addr: number, value: number) {
        switch (addr) {
            case 0xff51:
                this.vramSource = (value << 8) | (this.vramSource & 0xf0);
                break;
            case 0xff52:
                this.vramSource = (this.vramSource & 0xff00) | (value & 0xf0);
                break;
            case 0xff53:
                this.vramDest = ((value & 0x1f) << 8) | (this.vramDest & 0xf0);
                break;
            case 0xff54:
                this.vramDest = (this.vramDest & 0x1f00) | (value & 0xf0);
                break;
            case 0xff55:
                if (this.hblankDma && !(value & 0x80)) {
                    this.hblankDma = false;
                    return;
                }
                this.blocksLeft = (value & 0x7f) + 1;
                this.hblankDma = (value & 0x80) !== 0;
                if (this.hblankDma) {
                    this.hblankUsed = false;
                    this.processHdma();
                } else {
                    this.transferBlocks(this.blocksLeft);
                }
                break;
        }
    }

    processHdma() {
        if (!this.hblankDma || this.transferring) return;
        const ppu = this.bus.ppu;
        if (ppu.mode !== PpuMode.HBlank || ppu.scanline >= SCREEN_HEIGHT) {
            this.hblankUsed = false;
        } else if (!this.hblankUsed && !this.bus.cpu.halted) {
            this.hblankUsed = true;
            this.transferBlocks(1);
        }
    }

    private transferBlocks(count: number) {
        // advanceCycles also clocks the PPU, timer, serial and OAM DMA.
        this.transferring = true;
        const byteCycles = this.bus.doubleSpeed ? 4 : 2;
        this.bus.cpu.advanceCycles(byteCycles);
        for (let block = 0; block < count; block++) {
            for (let byte = 0; byte < VRAM_BLOCK_SIZE; byte++) {
                const src = this.vramSource;
                const valid = src < 0x8000 || (src >= 0xa000 && src < 0xe000);
                const value = valid ? this.bus.readDma(src) : 0xff;
                this.bus.cpu.advanceCycles(byteCycles);
                this.bus.writeDma(0x8000 | this.vramDest, value);
                this.vramSource = (src + 1) & 0xffff;
                this.vramDest = (this.vramDest + 1) & 0x1fff;
            }
            this.blocksLeft--;
            if (this.vramDest === 0) break;
        }
        if (!this.bus.doubleSpeed) this.bus.cpu.advanceCycles(2);
        this.transferring = false;
        if (this.blocksLeft === 0 || this.vramDest === 0) this.hblankDma = false;
    }
}
