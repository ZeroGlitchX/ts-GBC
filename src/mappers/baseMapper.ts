import type { MapperKind } from './mapperTypes.js';
import type { CartridgeClock } from '../cartridge.js';

export interface MapperOptions {
    cartType?: number;
    mapperType?: MapperKind;
    isMbc1m?: boolean;
}

// Banking registers are currently owned by the machine and reset on power-on.
export interface MapperState {
    cartRam: Uint8Array | null;
    cartRamSize: number;
    prgRomSize: number;
    romBank: number;
    ramBank: number;
    ramEnabled: boolean;
    bankingMode: number;
    mbc1PrgBank: number;
    mbc1RamBank: number;
    mbc1RamEnabled: boolean;
    mbc1Mode: boolean;
    mmm01Locked: boolean;
    mmm01OuterPrgBank: number;
    mmm01PrgBank: number;
    mmm01RamBank: number;
    mmm01RamEnabled: boolean;
    wisdomTreeBank: number;
    gbsPrgBank: number;
}

class BaseMapper {
    readonly rtc: CartridgeClock | null = null;
    readonly gameboy: MapperState;
    readonly mapperType: MapperKind | null;
    readonly cartType: number | null;

    constructor(gameboy: MapperState, options: MapperOptions = {}) {
        this.gameboy = gameboy;
        this.cartType = options.cartType ?? null;
        this.mapperType = options.mapperType ?? null;
    }

    getRomAddress(addr: number) {
        return addr;
    }

    isRamEnabled() {
        return false;
    }

    getActiveRamBank() {
        return 0;
    }

    readCartRam(addr: number) {
        const gb = this.gameboy;
        if (!gb.cartRam || gb.cartRamSize === 0) {
            return 0xFF;
        }
        if (!this.isRamEnabled()) {
            return 0xFF;
        }
        const ramBank = this.getActiveRamBank();
        const ramAddr = (ramBank * 0x2000) + (addr & 0x1FFF);
        return gb.cartRam[ramAddr % gb.cartRamSize];
    }

    writeCartRam(addr: number, value: number) {
        const gb = this.gameboy;
        if (!gb.cartRam || gb.cartRamSize === 0) {
            return false;
        }
        if (!this.isRamEnabled()) {
            return false;
        }
        const ramBank = this.getActiveRamBank();
        const ramAddr = (ramBank * 0x2000) + (addr & 0x1FFF);
        const index = ramAddr % gb.cartRamSize;
        const byte = value & 0xFF;
        if (gb.cartRam[index] === byte) return false;
        gb.cartRam[index] = byte;
        return true;
    }

    writeMbc(addr: number, value: number) {
        void addr;
        void value;
    }
}

export { BaseMapper };
