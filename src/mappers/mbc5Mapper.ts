import { BaseMapper } from './baseMapper.js';

class Mbc5Mapper extends BaseMapper {
    getRomAddress(addr: number) {
        if (addr < 0x4000) {
            return addr;
        }
        return (this.gameboy.romBank * 0x4000) + (addr & 0x3FFF);
    }

    isRamEnabled() {
        return !!this.gameboy.ramEnabled;
    }

    getActiveRamBank() {
        return this.gameboy.ramBank & 0xFF;
    }

    writeMbc(addr: number, value: number) {
        const gb = this.gameboy;
        if (addr < 0x2000) {
            gb.ramEnabled = (value & 0x0F) === 0x0A;
        } else if (addr < 0x3000) {
            gb.romBank = (gb.romBank & 0x100) | value;
        } else if (addr < 0x4000) {
            gb.romBank = (gb.romBank & 0xFF) | ((value & 0x01) << 8);
        } else if (addr < 0x6000) {
            gb.ramBank = value & 0x0F;
        }
    }
}

export { Mbc5Mapper };
