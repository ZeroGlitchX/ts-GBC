import type { MapperOptions, MapperState } from './baseMapper.js';
import { BaseMapper } from './baseMapper.js';

class Mbc1Mapper extends BaseMapper {
    readonly isMbc1m: boolean;

    constructor(gameboy: MapperState, options: MapperOptions = {}) {
        super(gameboy, options);
        this.isMbc1m = !!options.isMbc1m;
    }

    getMbc1Shift() {
        return this.isMbc1m ? 4 : 5;
    }

    getMbc1Mask() {
        return this.isMbc1m ? 0x0F : 0x1F;
    }

    getRomAddress(addr: number) {
        const shift = this.getMbc1Shift();
        const mask = this.getMbc1Mask();
        const gb = this.gameboy;
        const bankHigh = (gb.mbc1RamBank & 0x03) << shift;
        const bank0 = gb.mbc1Mode ? bankHigh : 0;
        const bank1 = (gb.mbc1PrgBank & mask) | bankHigh;
        const bank = addr < 0x4000 ? bank0 : bank1;
        return (bank * 0x4000) + (addr & 0x3FFF);
    }

    isRamEnabled() {
        return !!this.gameboy.mbc1RamEnabled;
    }

    getActiveRamBank() {
        return this.gameboy.mbc1Mode ? (this.gameboy.mbc1RamBank & 0x03) : 0;
    }

    writeMbc(addr: number, value: number) {
        const gb = this.gameboy;
        switch (addr & 0x6000) {
            case 0x0000:
                gb.mbc1RamEnabled = (value & 0x0F) === 0x0A;
                break;
            case 0x2000: {
                const mask = this.getMbc1Mask();
                let bank = value & mask;
                if (bank === 0) {
                    bank = 1;
                }
                gb.mbc1PrgBank = bank;
                break;
            }
            case 0x4000:
                gb.mbc1RamBank = value & 0x03;
                break;
            case 0x6000:
                gb.mbc1Mode = (value & 0x01) !== 0;
                break;
        }
    }
}

export { Mbc1Mapper };
