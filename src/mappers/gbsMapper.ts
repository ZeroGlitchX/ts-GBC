import { BaseMapper } from './baseMapper.js';

class GbsMapper extends BaseMapper {
    getRomAddress(addr: number) {
        if (addr < 0x4000) {
            return addr;
        }
        return (this.gameboy.gbsPrgBank * 0x4000) + (addr & 0x3FFF);
    }

    isRamEnabled() {
        return this.gameboy.cartRamSize > 0;
    }

    writeMbc(addr: number, value: number) {
        if (addr >= 0x2000 && addr < 0x4000) {
            this.gameboy.gbsPrgBank = Math.max(1, value);
        }
    }
}

export { GbsMapper };
