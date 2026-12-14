/**
 * GameBoy Color Console Emulator
 * Main emulator class that coordinates all components
 * Reference: Mesen2 emulator by SourMesen
 **/

import { State } from './saveState.js';
import { GbCpu, IrqSource, type CpuBus } from './cpu.js';
import { GbApu, type AudioSink } from './apu.js';
import { GbPpu, SCREEN_WIDTH, SCREEN_HEIGHT, SCANLINE_COUNT, CYCLES_PER_SCANLINE } from './ppu.js';
import { GbTimer } from './timer.js';
import { GbDmaController } from './dmaController.js';
import { prepareCartridge, type BatteryStore, type CartridgeBattery } from './cartridge.js';
import { GameboyHeader } from './gameboyHeader.js';
import { parseGbsHeader } from './gbsHeader.js';
import { BootRomType, getBootRom, initializeDmgVram, type BootRomKind } from './bootRoms.js';
import type { BaseMapper, MapperState } from './mappers/baseMapper.js';
import { MapperType } from './mappers/mapperTypes.js';
import { createMapper } from './mappers/mapperFactory.js';

// GameBoy Model Types
const GameboyModel = Object.freeze({
    Gameboy: 0,           // Original DMG
    GameboyColor: 1,      // GBC
    SuperGameboy: 2       // SGB
});

// CGB Compatibility flags from ROM header
const CgbCompat = {
    Gameboy: 0x00,              // DMG only
    GameboyColorSupport: 0x80,  // Works on both DMG and CGB
    GameboyColorExclusive: 0xC0 // CGB only
};

// Memory sizes
const SPRITE_RAM_SIZE = 0xA0;   // 160 bytes OAM
const HIGH_RAM_SIZE = 0x7F;     // 127 bytes HRAM
const EMPTY_RAM = new Uint8Array(0);

// Display constants
const CYCLES_PER_FRAME = SCANLINE_COUNT * CYCLES_PER_SCANLINE; // 70224

// Clock speed
const CLOCK_SPEED_NORMAL = 4194304;  // ~4.19 MHz
const CLOCK_SPEED_DOUBLE = 8388608;  // ~8.39 MHz (CGB double speed)

// Target FPS
const TARGET_FPS = 59.7275;

// A set bit means pressed. JOYP inverts the selected four-bit groups on read.
export const Button = {
    right: 1, left: 2, up: 4, down: 8, a: 16, b: 32, select: 64, start: 128
} as const;

export interface GameboyOptions {
    /** Auto selects original hardware for monochrome diagnostics. The page always uses CGB hardware. */
    hardware?: 'auto' | 'cgb';
    audio?: AudioSink;
    battery?: BatteryStore;
    /** Milliseconds since epoch for the cartridge clock, independent of CPU speed. */
    now?: () => number;
}

/** One machine. The caller supplies input and decides when to advance time. */
class Gameboy implements CpuBus, MapperState {
    readonly cpu = new GbCpu();
    readonly ppu = new GbPpu();
    readonly apu: GbApu;
    readonly timer = new GbTimer(this);
    readonly dma = new GbDmaController(this);

    readonly spriteRam = new Uint8Array(SPRITE_RAM_SIZE);
    readonly highRam = new Uint8Array(HIGH_RAM_SIZE);
    readonly ioRegisters = new Uint8Array(0x80);
    cartridge: ReturnType<typeof prepareCartridge> | null = null;
    mapper: BaseMapper | null = null;
    battery: CartridgeBattery | null = null;
    gbsHeader: ReturnType<typeof parseGbsHeader> = null;
    lastLoadError: string | null = null;

    private bootRom: Uint8Array | null = null;
    private bootRomType: BootRomKind | null = null;
    private useBootRom = false;
    bootRomEnabled = false;

    // Banking registers shared with the active mapper.
    mbc1RamEnabled = false;
    mbc1PrgBank = 1;
    mbc1RamBank = 0;
    mbc1Mode = false;
    mmm01Locked = false;
    mmm01RamEnabled = false;
    mmm01PrgBank = 0;
    mmm01RamBank = 0;
    mmm01OuterPrgBank = 0;
    wisdomTreeBank = 0;
    gbsPrgBank = 1;
    romBank = 1;
    ramBank = 0;
    ramEnabled = false;
    bankingMode = 0;

    wramBank = 1;
    vramBank = 0;
    doubleSpeed = false;
    speedSwitchRequest = false;
    interruptEnable = 0;
    interruptFlags = 0;
    frameDots = 0;
    frameCount = 0;
    private ppuCycleRemainder = 0;
    private pressed = 0;
    private cgbRegRpInfrared = 0;
    private cgbRegFF72 = 0;
    private cgbRegFF73 = 0;
    private cgbRegFF74 = 0;
    private cgbRegFF75 = 0;

    constructor(private readonly options: GameboyOptions = {}) {
        this.apu = new GbApu(options.audio);
        this.cpu.init(this);
    }

    get header() { return this.cartridge?.header ?? null; }
    get cgbMode() { return this.cartridge?.cgbMode ?? false; }
    get colorHardware() { return this.cartridge?.colorHardware ?? (this.options.hardware === 'cgb'); }
    get model() { return this.colorHardware ? GameboyModel.GameboyColor : GameboyModel.Gameboy; }
    get mapperType() { return this.cartridge?.mapperType ?? MapperType.Rom; }
    get cartType() { return this.cartridge?.cartType ?? 0; }
    get gbxFooter() { return this.cartridge?.gbxFooter ?? null; }
    get isMbc1m() { return this.cartridge?.isMbc1m ?? false; }
    get hasBattery() { return this.battery !== null; }
    get cartRamDirty() { return this.battery?.ramDirty ?? false; }
    get cartRam() { return this.cartridge?.cartRam ?? null; }
    get cartRamSize() { return this.cartRam?.length ?? 0; }
    get prgRomSize() { return this.cartridge?.prgRom.length ?? 0; }
    get videoRamSize() { return this.videoRam.length; }
    get videoRam() { return this.cartridge?.videoRam ?? EMPTY_RAM; }
    get workRam() { return this.cartridge?.workRam ?? EMPTY_RAM; }

    loadRom(data: ArrayBuffer | Uint8Array): boolean {
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        this.gbsHeader = parseGbsHeader(bytes);
        if (this.gbsHeader) {
            this.lastLoadError = 'GBS playback is unsupported';
            return false;
        }

        // Validate before flushing. Load the incoming battery after the flush
        // so reloading the same title restores its most recent writes.
        try {
            const cart = prepareCartridge(bytes, this.options.hardware === 'cgb' ||
                (this.useBootRom && this.bootRomType === BootRomType.Cgb));
            const mapper = createMapper(this, cart, this.options.now);
            if (!this.saveBattery()) {
                this.lastLoadError = 'Could not save the current cartridge';
                return false;
            }
            const battery = cart.hasBattery ? {
                title: cart.header.title, ram: cart.cartRam, ramDirty: false, rtc: mapper.rtc
            } : null;
            if (battery) this.options.battery?.load(battery);
            this.cartridge = cart;
            this.mapper = mapper;
            this.battery = battery;
        } catch (error) {
            this.lastLoadError = error instanceof Error ? error.message : 'Failed to load ROM';
            return false;
        }

        this.lastLoadError = null;
        this.applyBootRomSelection();
        this.spriteRam.fill(0);
        this.highRam.fill(0);
        this.powerOn();
        return true;
    }

    eject(): boolean {
        // Leave the cartridge playable if its battery RAM or clock could not be saved.
        if (!this.saveBattery()) return false;
        this.cartridge = this.mapper = this.battery = this.gbsHeader = null;
        this.lastLoadError = null;
        return true;
    }

    saveBattery(): boolean {
        const battery = this.battery;
        if (!battery || !(battery.ramDirty || battery.rtc?.dirty)) return true;
        return this.options.battery?.save(battery) ?? true;
    }

    get stateId() {
        const cart = this.cartridge;
        if (!cart) throw new Error('Load a cartridge first');
        // GBX overrides can change banking and memory sizes for identical bytes.
        return [cart.romHash, cart.prgRomSize, this.model, cart.mapperType, cart.cartType,
            cart.cartRamSize, Number(cart.isMbc1m), Number(cart.hasBattery),
            this.useBootRom ? this.bootRomType ?? 'auto' : 'skip'].join('-');
    }

    /** Capture between instructions, with no ROM bytes or host objects. */
    saveState() {
        return State.capture(this.stateId, s => this.syncState(s));
    }

    loadState(bytes: Uint8Array) {
        State.restore(this.stateId, bytes, s => this.syncState(s), () => {
            // Protect pending in-game progress before replacing cartridge RAM.
            if (!this.saveBattery()) throw new Error('Could not save the current cartridge');
        });
        if (this.battery) this.battery.ramDirty = false;
        this.options.audio?.clear();
    }

    private syncState(s: State) {
        this.bootRomEnabled = s.flag(this.bootRomEnabled);
        this.mbc1RamEnabled = s.flag(this.mbc1RamEnabled);
        this.mbc1PrgBank = s.int(this.mbc1PrgBank);
        this.mbc1RamBank = s.int(this.mbc1RamBank);
        this.mbc1Mode = s.flag(this.mbc1Mode);
        this.mmm01Locked = s.flag(this.mmm01Locked);
        this.mmm01RamEnabled = s.flag(this.mmm01RamEnabled);
        this.mmm01PrgBank = s.int(this.mmm01PrgBank);
        this.mmm01RamBank = s.int(this.mmm01RamBank);
        this.mmm01OuterPrgBank = s.int(this.mmm01OuterPrgBank);
        this.wisdomTreeBank = s.int(this.wisdomTreeBank, 0xffff);
        this.gbsPrgBank = s.int(this.gbsPrgBank, 0xffff);
        this.romBank = s.int(this.romBank, 0xffff);
        this.ramBank = s.int(this.ramBank);
        this.ramEnabled = s.flag(this.ramEnabled);
        this.bankingMode = s.int(this.bankingMode);
        this.wramBank = s.int(this.wramBank, 7, 1);
        this.vramBank = s.int(this.vramBank, 1);
        this.doubleSpeed = s.flag(this.doubleSpeed);
        this.speedSwitchRequest = s.flag(this.speedSwitchRequest);
        this.interruptEnable = s.int(this.interruptEnable);
        this.interruptFlags = s.int(this.interruptFlags);
        this.frameDots = s.int(this.frameDots, Number.MAX_SAFE_INTEGER);
        this.frameCount = s.int(this.frameCount, Number.MAX_SAFE_INTEGER);
        this.ppuCycleRemainder = s.real(this.ppuCycleRemainder, 0, 1);
        this.cgbRegRpInfrared = s.int(this.cgbRegRpInfrared);
        this.cgbRegFF72 = s.int(this.cgbRegFF72);
        this.cgbRegFF73 = s.int(this.cgbRegFF73);
        this.cgbRegFF74 = s.int(this.cgbRegFF74);
        this.cgbRegFF75 = s.int(this.cgbRegFF75);
        s.block(this.spriteRam);
        s.block(this.highRam);
        s.block(this.ioRegisters);
        s.block(this.workRam);
        s.block(this.videoRam);
        if (this.cartRam) s.block(this.cartRam);
        this.mapper?.rtc?.syncState(s);
        this.cpu.syncState(s);
        this.timer.syncState(s);
        this.dma.syncState(s);
        this.ppu.syncState(s);
        this.apu.syncState(s);
    }

    private applyBootRomSelection() {
        if (!this.useBootRom) return;
        this.bootRom = getBootRom(this.bootRomType ?? (this.colorHardware ? BootRomType.Cgb : BootRomType.Dmg));
    }

    enableBootRom(type: BootRomKind | null = null) {
        this.useBootRom = true;
        this.bootRomType = type;
        this.applyBootRomSelection();
    }

    disableBootRom() {
        this.useBootRom = false;
        this.bootRomEnabled = false;
    }

    setBootRomType(type: BootRomKind, enable = true) {
        this.bootRomType = type;
        this.bootRom = getBootRom(type);
        this.useBootRom = enable && !!this.bootRom;
    }

    /**
     * Power on the console
     */
    powerOn() {
        // The cartridge clock keeps running across a console reset.
        this.mapper?.rtc?.resetLatch();
        this.cpu.reset();

        this.bootRomEnabled = this.useBootRom && !!this.bootRom;
        this.ppu.init(this);
        this.timer.reset();
        this.dma.reset();
        this.apu.reset(this.colorHardware, this.bootRomEnabled);
        this.ioRegisters.fill(0);
        this.cgbRegRpInfrared = 0;
        this.cgbRegFF72 = 0;
        this.cgbRegFF73 = 0;
        this.cgbRegFF74 = 0;
        this.cgbRegFF75 = 0;
        // Set initial register values (post-boot ROM values)
        if (!this.bootRomEnabled) {
            // Skip boot ROM - set registers to post-boot state
            if (this.colorHardware) {
                // The physical CPU identifies as a CGB even in compatibility mode.
                const cart = this.cartridge;
                const boot = cart?.compatibility;
                if (boot) {
                    initializeDmgVram(this.videoRam, cart.prgRom, boot.withMap);
                    this.ppu.cgbBgPalettes.set(boot.colors.subarray(0, 4));
                    this.ppu.cgbObjPalettes.set(boot.colors.subarray(4));
                }
                this.cpu.a = 0x11;
                this.cpu.f = 0x80;
                this.cpu.b = boot?.checksum ?? 0;
                this.cpu.c = 0x00;
                this.cpu.d = boot ? 0 : 0xff;
                this.cpu.e = boot ? 0x08 : 0x56;
                this.cpu.h = 0;
                this.cpu.l = boot ? 0x7c : 0x0d;
                this.cpu.sp = 0xFFFE;
                this.cpu.pc = 0x0100;
            } else {
                // DMG post-boot values
                if (this.cartridge) initializeDmgVram(this.videoRam, this.cartridge.prgRom);
                this.cpu.a = 0x01;
                this.cpu.f = 0xB0;
                this.cpu.b = 0x00;
                this.cpu.c = 0x13;
                this.cpu.d = 0x00;
                this.cpu.e = 0xD8;
                this.cpu.h = 0x01;
                this.cpu.l = 0x4D;
                this.cpu.sp = 0xFFFE;
                this.cpu.pc = 0x0100;
            }

            // Initialize I/O registers to post-boot values
            this.initializeIORegisters();
            this.syncPpuStateFromIo();
            this.ppu.skipBootRom();
        }
        this.syncTimingStateFromIo();

        // Reset state
        this.romBank = 1;
        this.ramBank = 0;
        this.ramEnabled = this.mapperType === MapperType.Rom && this.cartRamSize > 0;
        this.bankingMode = 0;
        this.mbc1RamEnabled = false;
        this.mbc1PrgBank = 1;
        this.mbc1RamBank = 0;
        this.mbc1Mode = false;

        this.mmm01Locked = false;
        this.mmm01RamEnabled = false;
        this.mmm01PrgBank = 0;
        this.mmm01RamBank = 0;
        this.mmm01OuterPrgBank = 0;

        this.wisdomTreeBank = 0;
        this.gbsPrgBank = 1;
        this.wramBank = 1;
        this.vramBank = this.ppu.cgbVramBank;
        this.doubleSpeed = false;
        this.speedSwitchRequest = false;
        this.interruptEnable = 0;
        this.interruptFlags = 0xE1; // VBlank, LCD STAT, Timer, Serial, Joypad unused bits set

        // Reset timing
        this.frameDots = 0;
        this.frameCount = 0;
        this.ppuCycleRemainder = 0;
    }

    /**
     * Initialize I/O registers to post-boot ROM values
     */
    private initializeIORegisters() {
        // Joypad
        this.ioRegisters[0x00] = 0xCF; // P1/JOYP

        // Serial
        this.ioRegisters[0x01] = 0x00; // SB
        this.ioRegisters[0x02] = 0x7E; // SC

        // Timer
        this.ioRegisters[0x05] = 0x00; // TIMA
        this.ioRegisters[0x06] = 0x00; // TMA
        this.ioRegisters[0x07] = 0xF8; // TAC

        // Interrupt flag
        this.ioRegisters[0x0F] = 0xE1; // IF

        // LCD
        this.ioRegisters[0x40] = 0x91; // LCDC
        this.ioRegisters[0x41] = 0x85; // STAT (mode 1, LYC=LY)
        this.ioRegisters[0x42] = 0x00; // SCY
        this.ioRegisters[0x43] = 0x00; // SCX
        this.ioRegisters[0x44] = 0x00; // LY
        this.ioRegisters[0x45] = 0x00; // LYC
        this.ioRegisters[0x47] = 0xFC; // BGP
        this.ioRegisters[0x48] = 0xFF; // OBP0
        this.ioRegisters[0x49] = 0xFF; // OBP1
        this.ioRegisters[0x4A] = 0x00; // WY
        this.ioRegisters[0x4B] = 0x00; // WX

        if (this.cgbMode) {
            // CGB-specific registers
            this.ioRegisters[0x4D] = 0x7E; // KEY1 (normal speed, unarmed)
            this.ioRegisters[0x4F] = 0xFE; // VBK (tile data bank 0)
            this.ioRegisters[0x55] = 0xFF; // HDMA5
            this.ioRegisters[0x68] = 0xC0; // BCPS
            this.ioRegisters[0x69] = 0xFF; // BCPD
            this.ioRegisters[0x6A] = 0xC0; // OCPS
            this.ioRegisters[0x6B] = 0xFF; // OCPD
            this.ioRegisters[0x70] = 0xF8; // SVBK (WRAM bank)
        }
    }

    /**
     * Apply IO register values to the PPU after power-on/reset.
     */
    private syncPpuStateFromIo() {
        this.ppu.write(0xFF40, this.ioRegisters[0x40]);
        this.ppu.write(0xFF41, this.ioRegisters[0x41]);
        this.ppu.write(0xFF42, this.ioRegisters[0x42]);
        this.ppu.write(0xFF43, this.ioRegisters[0x43]);
        this.ppu.write(0xFF45, this.ioRegisters[0x45]);
        this.ppu.write(0xFF47, this.ioRegisters[0x47]);
        this.ppu.write(0xFF48, this.ioRegisters[0x48]);
        this.ppu.write(0xFF49, this.ioRegisters[0x49]);
        this.ppu.write(0xFF4A, this.ioRegisters[0x4A]);
        this.ppu.write(0xFF4B, this.ioRegisters[0x4B]);

        if (this.cgbMode) {
            this.ppu.writeCgbRegister(0xFF4F, this.ioRegisters[0x4F]);
            this.ppu.writeCgbRegister(0xFF68, this.ioRegisters[0x68]);
            this.ppu.writeCgbRegister(0xFF69, this.ioRegisters[0x69]);
            this.ppu.writeCgbRegister(0xFF6A, this.ioRegisters[0x6A]);
            this.ppu.writeCgbRegister(0xFF6B, this.ioRegisters[0x6B]);
        }

        this.vramBank = this.ppu.cgbVramBank;
    }

    /**
     * Apply timer/serial IO register values after power-on/reset.
     */
    private syncTimingStateFromIo() {
        // CPU time starts just before the first opcode fetch at $0100.
        const divider = this.bootRomEnabled ? 0 : this.cgbMode ? 0x1ea0 : this.colorHardware ? 0x267c : 0xabc8;
        this.ioRegisters[0x04] = divider >> 8;
        this.timer.syncFromIo(this.ioRegisters, divider & 255, this.cgbMode);
        this.timer.syncIoRegisters(this.ioRegisters);
    }

    // ============================================
    // Memory Interface (for CPU)
    // ============================================

    /**
     * Read byte from memory
     * @param {number} addr - 16-bit address
     * @returns {number} Byte value
     */
    read(addr: number): number {
        return this.readInternal(addr, false);
    }

    readDma(addr: number): number {
        return this.readInternal(addr, true);
    }

    private readInternal(addr: number, isDma: boolean): number {
        addr &= 0xFFFF;

        if (!isDma) {
            const conflictValue = this.dma.getConflictReadValue(addr);
            if (conflictValue !== null) {
                return conflictValue;
            }
        }

        const ppu = this.ppu;

        // ROM: 0x0000-0x7FFF
        if (addr < 0x8000) {
            if (addr < 0x4000 && this.bootRomEnabled && this.bootRom) {
                const inDmgBoot = addr < 0x0100;
                const inCgbBoot = this.colorHardware && addr >= 0x0200 && addr < 0x0900;
                if ((inDmgBoot || inCgbBoot) && addr < this.bootRom.length) {
                    return this.bootRom[addr];
                }
            }
            if (!this.cartridge || !this.mapper) return 0xff;
            const rom = this.cartridge.prgRom;
            return rom[this.mapper.getRomAddress(addr) % rom.length];
        }

        // Video RAM: 0x8000-0x9FFF
        if (addr < 0xA000) {
            if (!isDma && !ppu.isVramReadAllowed()) {
                return 0xFF;
            }
            const vramAddr = (addr & 0x1FFF) + (this.vramBank * 0x2000);
            return this.videoRam[vramAddr % this.videoRamSize];
        }

        // External RAM: 0xA000-0xBFFF
        if (addr < 0xC000) {
            return this.mapper?.readCartRam(addr) ?? 0xff;
        }

        // Work RAM Bank 0: 0xC000-0xCFFF
        if (addr < 0xD000) {
            return this.workRam[addr & 0x0FFF];
        }

        // Work RAM Bank 1-7: 0xD000-0xDFFF
        if (addr < 0xE000) {
            const wramAddr = (addr & 0x0FFF) + (this.wramBank * 0x1000);
            return this.workRam[wramAddr % this.workRam.length];
        }

        // Echo RAM: 0xE000-0xFDFF (mirror of C000-DDFF)
        if (addr < 0xFE00) {
            return this.readInternal(addr - 0x2000, isDma);
        }

        // OAM: 0xFE00-0xFE9F
        if (addr < 0xFEA0) {
            if (!isDma && this.dma.isOamDmaRunning()) {
                return 0xFF;
            }
            if (!isDma && !ppu.isOamReadAllowed()) {
                return 0xFF;
            }
            return this.spriteRam[addr & 0xFF];
        }

        // Unusable: 0xFEA0-0xFEFF
        if (addr < 0xFF00) {
            return 0xFF;
        }

        // I/O Registers: 0xFF00-0xFF7F
        if (addr < 0xFF80) {
            return this.readIO(addr);
        }

        // High RAM: 0xFF80-0xFFFE
        if (addr < 0xFFFF) {
            return this.highRam[addr & 0x7F];
        }

        // Interrupt Enable: 0xFFFF
        return this.interruptEnable;
    }

    /**
     * Write byte to memory
     * @param {number} addr - 16-bit address
     * @param {number} value - Byte value
     */
    write(addr: number, value: number) {
        this.writeInternal(addr, value, false);
    }

    // Only CPU writes occupy an M-cycle. Keep direct register writes (including
    // power-on initialization) instantaneous. DMG timing follows Mealybug mode 3.
    writeLcdCycle(addr: number, value: number) {
        const control = addr === 0xff40 && (value & 0x80) !== 0;
        const palette = addr >= 0xff47 && addr <= 0xff49;
        const scroll = addr === 0xff42 || addr === 0xff43;
        if (!this.cgbMode && this.ppu.lcdEnabled && (control || palette || scroll)) {
            if (scroll) {
                this.cpu.advanceCycles(3);
            } else {
                this.cpu.advanceCycles(2);
                this.ppu.beginDmgWrite(addr, value);
                this.cpu.advanceCycles(1);
            }
            this.write(addr, value);
            this.cpu.advanceCycles(1);
        } else {
            this.cpu.advanceCycles(4);
            this.write(addr, value);
        }
    }

    writeDma(addr: number, value: number) {
        this.writeInternal(addr, value, true);
    }

    private writeInternal(addr: number, value: number, isDma: boolean): void {
        addr &= 0xFFFF;
        value &= 0xFF;

        const ppu = this.ppu;

        // ROM area: 0x0000-0x7FFF (MBC registers)
        if (addr < 0x8000) {
            if (!isDma) {
                this.mapper?.writeMbc(addr, value);
            }
            return;
        }

        // Video RAM: 0x8000-0x9FFF
        if (addr < 0xA000) {
            if (!isDma && !ppu.isVramWriteAllowed()) {
                return;
            }
            const vramAddr = (addr & 0x1FFF) + (this.vramBank * 0x2000);
            this.videoRam[vramAddr % this.videoRamSize] = value;
            return;
        }

        // External RAM: 0xA000-0xBFFF
        if (addr < 0xC000) {
            if (this.mapper?.writeCartRam(addr, value) && this.battery) this.battery.ramDirty = true;
            return;
        }

        // Work RAM Bank 0: 0xC000-0xCFFF
        if (addr < 0xD000) {
            this.workRam[addr & 0x0FFF] = value;
            return;
        }

        // Work RAM Bank 1-7: 0xD000-0xDFFF
        if (addr < 0xE000) {
            const wramAddr = (addr & 0x0FFF) + (this.wramBank * 0x1000);
            this.workRam[wramAddr % this.workRam.length] = value;
            return;
        }

        // Echo RAM: 0xE000-0xFDFF
        if (addr < 0xFE00) {
            this.writeInternal(addr - 0x2000, value, isDma);
            return;
        }

        // OAM: 0xFE00-0xFE9F
        if (addr < 0xFEA0) {
            if (!isDma && this.dma.isOamDmaRunning()) {
                return;
            }
            if (!isDma && !ppu.isOamWriteAllowed()) {
                return;
            }
            this.spriteRam[addr & 0xFF] = value;
            return;
        }

        // Unusable: 0xFEA0-0xFEFF
        if (addr < 0xFF00) {
            return;
        }

        // I/O Registers: 0xFF00-0xFF7F
        if (addr < 0xFF80) {
            this.writeIO(addr, value);
            return;
        }

        // High RAM: 0xFF80-0xFFFE
        if (addr < 0xFFFF) {
            this.highRam[addr & 0x7F] = value;
            return;
        }

        // Interrupt Enable: 0xFFFF
        this.interruptEnable = value;
    }

    /**
     * Read I/O register
     */
    readIO(addr: number): number {
        const reg = addr & 0x7F;
        const ppu = this.ppu;
        const fullAddr = 0xFF00 | reg;
        const cgbEnabled = ppu.cgbEnabled;

        if (reg >= 0x10 && reg <= 0x3F) {
            return this.apu.read(fullAddr);
        }

        switch (reg) {
            case 0x00: // P1/JOYP - Joypad
                return this.readJoypad();

            case 0x01: // SB - Serial transfer data
            case 0x02: // SC - Serial transfer control
            case 0x04: // DIV - Divider
            case 0x05: // TIMA - Timer counter
            case 0x06: // TMA - Timer modulo
            case 0x07: // TAC - Timer control
                return this.timer.read(fullAddr);

            case 0x0F: // IF - Interrupt flag
                return this.interruptFlags | 0xE0;

            case 0x40: // LCDC
            case 0x41: // STAT
            case 0x42: // SCY
            case 0x43: // SCX
            case 0x44: // LY
            case 0x45: // LYC
            case 0x47: // BGP
            case 0x48: // OBP0
            case 0x49: // OBP1
            case 0x4A: // WY
            case 0x4B: // WX
                return ppu.read(fullAddr);

            case 0x46: // DMA - OAM DMA transfer
                return this.dma.readOamDma();

            case 0x4D: // KEY1 - Speed switch (CGB)
                if (cgbEnabled) {
                    return (this.doubleSpeed ? 0x80 : 0x00) |
                           (this.speedSwitchRequest ? 0x01 : 0x00) | 0x7E;
                }
                return 0xFF;

            case 0x4C: // LCDMODE (CGB boot ROM)
                return 0xFF;

            case 0x4F: // VBK - VRAM bank (CGB)
            case 0x68: // BCPS - BG palette index (CGB)
            case 0x69: // BCPD - BG palette data (CGB)
            case 0x6A: // OCPS - OBJ palette index (CGB)
            case 0x6B: // OCPD - OBJ palette data (CGB)
                return ppu.readCgbRegister(fullAddr);

            case 0x56: // RP - Infrared port (CGB)
                if (cgbEnabled) {
                    return this.cgbRegRpInfrared | 0x3E;
                }
                return 0xFF;

            case 0x51:
            case 0x52:
            case 0x53:
            case 0x54:
            case 0x55:
                return cgbEnabled ? this.dma.readCgb(fullAddr) : 0xFF;

            case 0x70: // SVBK - WRAM bank (CGB)
                if (cgbEnabled) {
                    return this.wramBank | 0xF8;
                }
                return 0xFF;

            case 0x72:
                return cgbEnabled ? this.cgbRegFF72 : 0xFF;

            case 0x73:
                return cgbEnabled ? this.cgbRegFF73 : 0xFF;

            case 0x74:
                return cgbEnabled ? this.cgbRegFF74 : 0xFF;

            case 0x75:
                return cgbEnabled ? (this.cgbRegFF75 | 0x8F) : 0xFF;

            case 0x76: // PCM12
            case 0x77: // PCM34
                return this.colorHardware ? this.apu.read(fullAddr) : 0xFF;

            default:
                return this.ioRegisters[reg];
        }
    }

    /**
     * Write I/O register
     */
    writeIO(addr: number, value: number) {
        const reg = addr & 0x7F;
        const ppu = this.ppu;
        const fullAddr = 0xFF00 | reg;
        const cgbEnabled = ppu.cgbEnabled;

        switch (reg) {
            case 0x00: // P1/JOYP - Joypad
                {
                    const previous = this.readJoypad();
                    this.ioRegisters[0] = value & 0x30;
                    this.checkJoypadEdge(previous);
                }
                break;

            case 0x01: // SB - Serial transfer data
            case 0x02: // SC - Serial transfer control
            case 0x04: // DIV - Divider (reset on write)
            case 0x05: // TIMA
            case 0x06: // TMA
            case 0x07: // TAC
                if (reg === 0x04) this.resetDivider();
                else this.timer.write(fullAddr, value);
                this.timer.syncIoRegisters(this.ioRegisters);
                break;

            case 0x0F: // IF - Interrupt flag
                this.interruptFlags = value & 0x1F;
                break;

            case 0x40: // LCDC
                ppu.write(fullAddr, value);
                this.ioRegisters[reg] = value;
                break;

            case 0x41: // STAT (bits 0-2 are read-only)
                ppu.write(fullAddr, value);
                this.ioRegisters[reg] = (value & 0x78) | (this.ioRegisters[reg] & 0x07);
                break;

            case 0x42: // SCY
            case 0x43: // SCX
            case 0x45: // LYC
            case 0x47: // BGP
            case 0x48: // OBP0
            case 0x49: // OBP1
            case 0x4A: // WY
            case 0x4B: // WX
                ppu.write(fullAddr, value);
                this.ioRegisters[reg] = value;
                break;

            case 0x44: // LY (read-only, reset on write)
                break;

            case 0x46: // DMA - OAM DMA transfer
                this.ioRegisters[reg] = value;
                this.dma.startOamDma(value);
                break;

            case 0x4D: // KEY1 - Speed switch (CGB)
                if (cgbEnabled) {
                    this.speedSwitchRequest = (value & 0x01) !== 0;
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x4C: // LCDMODE - CGB mode control (boot ROM only)
                if (this.colorHardware && this.bootRomEnabled) {
                    ppu.writeCgbRegister(fullAddr, value);
                }
                this.ioRegisters[reg] = value;
                break;

            case 0x51: case 0x52: case 0x53: case 0x54: case 0x55:
                if (cgbEnabled) this.dma.writeCgb(fullAddr, value);
                break;

            case 0x4F: // VBK - VRAM bank (CGB)
                if (cgbEnabled) {
                    ppu.writeCgbRegister(fullAddr, value);
                    this.vramBank = value & 0x01;
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x56: // RP - Infrared port (CGB)
                if (cgbEnabled) {
                    this.cgbRegRpInfrared = value & 0xC1;
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x68: // BCPS - BG palette index (CGB)
            case 0x69: // BCPD - BG palette data (CGB)
            case 0x6A: // OCPS - OBJ palette index (CGB)
            case 0x6B: // OCPD - OBJ palette data (CGB)
                if (cgbEnabled) {
                    ppu.writeCgbRegister(fullAddr, value);
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x50: // Disable boot ROM
                if (value & 0x01) {
                    this.bootRomEnabled = false;
                }
                break;

            case 0x70: // SVBK - WRAM bank (CGB)
                if (cgbEnabled) {
                    this.wramBank = (value & 0x07) || 1; // Bank 0 maps to bank 1
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x72:
                if (cgbEnabled) {
                    this.cgbRegFF72 = value;
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x73:
                if (cgbEnabled) {
                    this.cgbRegFF73 = value;
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x74:
                if (cgbEnabled) {
                    this.cgbRegFF74 = value;
                    this.ioRegisters[reg] = value;
                }
                break;

            case 0x75:
                if (cgbEnabled) {
                    this.cgbRegFF75 = value;
                    this.ioRegisters[reg] = value;
                }
                break;

            default:
                if (reg >= 0x10 && reg <= 0x3F) {
                    this.apu.write(fullAddr, value, this.timer.apuPhase(this.doubleSpeed));
                } else {
                    this.ioRegisters[reg] = value;
                }
                break;
        }
    }

    get buttons() { return this.pressed; }

    /** Replace the full active-high input mask in one operation. */
    setButtons(mask: number) {
        mask &= 0xff;
        if (this.pressed === mask) return;
        const previous = this.readJoypad();
        this.pressed = mask;
        this.checkJoypadEdge(previous);
        if (this.cpu.stopped) {
            this.cpu.stopped = false;
            this.cpu.halted = false;
        }
    }

    readJoypad() {
        const select = this.ioRegisters[0] & 0x30;
        const buttons = select & 0x20 ? 0 : this.pressed >> 4;
        const dpad = select & 0x10 ? 0 : this.pressed;
        return 0xc0 | select | (~(buttons | dpad) & 0x0f);
    }

    private checkJoypadEdge(previous: number) {
        const current = this.readJoypad();
        this.ioRegisters[0] = current & 0x3f;
        if (previous & ~current & 0x0f) this.requestInterrupt(IrqSource.Joypad);
    }

    // ============================================
    // Interrupt Handling
    // ============================================

    /**
     * Request an interrupt
     */
    requestInterrupt(source: number) {
        this.interruptFlags |= source;
    }

    /**
     * Clear an interrupt
     */
    clearIrq(source: number) {
        this.interruptFlags &= ~source;
        if (source === IrqSource.Serial && this.colorHardware) this.timer.acknowledgeSerial();
    }

    /**
     * Get pending interrupt requests (for CPU)
     */
    getIrqRequests() {
        return this.interruptFlags & this.interruptEnable;
    }

    private resetDivider() {
        if (this.timer.apuPhase(this.doubleSpeed) & 0x1000) this.apu.clockSequencer();
        this.timer.write(0xff04, 0);
    }

    // Clock the divider reset at the outgoing CPU speed.
    handleStop() {
        if (this.cgbMode && this.speedSwitchRequest) {
            this.resetDivider();
            this.timer.syncIoRegisters(this.ioRegisters);
            this.doubleSpeed = !this.doubleSpeed;
            this.speedSwitchRequest = false;
            this.ppuCycleRemainder = 0;
            return true;
        }
        return false;
    }

    /**
     * Execute non-CPU hardware for a number of cycles.
     */
    execHardware(cycles: number) {
        const phase = this.timer.apuPhase(this.doubleSpeed);
        this.timer.exec(cycles);
        this.timer.syncIoRegisters(this.ioRegisters);
        this.dma.exec(cycles);
        // Both peripherals run on the same fixed-rate clock.
        const ppuCycles = this.getPpuCycles(cycles);
        this.apu.step(ppuCycles, phase);
        this.frameDots += ppuCycles;
        if (ppuCycles > 0) this.ppu.exec(ppuCycles);
        this.dma.processHdma();
    }

    private getPpuCycles(cpuCycles: number) {
        if (!this.doubleSpeed) {
            return cpuCycles;
        }

        this.ppuCycleRemainder += cpuCycles / 2;
        const wholeCycles = Math.floor(this.ppuCycleRemainder);
        this.ppuCycleRemainder -= wholeCycles;
        return wholeCycles;
    }

    // ============================================
    // Execution
    // ============================================

    /**
     * Advance one frame budget. The returned RGB555 buffer belongs to the PPU.
     */
    runFrame() {
        if (!this.cartridge) throw new Error('Load a cartridge before running a frame');
        // LCD dots keep a constant rate across CPU speed changes, even with LCDC off.
        while (this.frameDots < CYCLES_PER_FRAME) {
            this.cpu.step();
        }
        this.frameDots -= CYCLES_PER_FRAME;
        this.frameCount++;
        return this.ppu.getDisplayBuffer();
    }

    /**
     * Get a partial snapshot for debugging
     */
    getState() {
        return {
            model: this.model,
            cgbMode: this.cgbMode,
            mapperType: this.mapperType,
            cartType: this.cartType,
            cpu: this.cpu.serialize(),
            romBank: this.romBank,
            ramBank: this.ramBank,
            wramBank: this.wramBank,
            vramBank: this.vramBank,
            ramEnabled: this.ramEnabled,
            doubleSpeed: this.doubleSpeed,
            interruptEnable: this.interruptEnable,
            interruptFlags: this.interruptFlags,
            frameCount: this.frameCount
        };
    }

    /**
     * Check if CGB mode
     */
    isCgb() {
        return this.cgbMode;
    }

    /**
     * Get current clock speed
     */
    getClockSpeed() {
        return this.doubleSpeed ? CLOCK_SPEED_DOUBLE : CLOCK_SPEED_NORMAL;
    }

    /**
     * Get FPS
     */
    getFps() {
        return TARGET_FPS;
    }

    /**
     * Get frame info
     */
    getFrameInfo() {
        return {
            width: SCREEN_WIDTH,
            height: SCREEN_HEIGHT,
            frameCount: this.frameCount,
            scanlineCount: SCANLINE_COUNT,
            cyclesPerScanline: CYCLES_PER_SCANLINE
        };
    }
}

// Export
export {
    Gameboy,
    GameboyHeader,
    GameboyModel,
    CgbCompat,
    SCREEN_WIDTH,
    SCREEN_HEIGHT,
    CLOCK_SPEED_NORMAL,
    CLOCK_SPEED_DOUBLE,
    TARGET_FPS
};
