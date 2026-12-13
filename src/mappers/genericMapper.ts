import { BaseMapper } from './baseMapper.js';
import { MapperType } from './mapperTypes.js';

class GenericMapper extends BaseMapper {
    getRomAddress(addr: number) {
        if (addr < 0x4000) {
            return addr;
        }
        return (this.gameboy.romBank * 0x4000) + (addr & 0x3FFF);
    }

    isRamEnabled() {
        return !!this.gameboy.ramEnabled;
    }

    writeMbc(addr: number, value: number) {
        const gb = this.gameboy;
        if (this.mapperType === MapperType.Rom) {
            return;
        }
        if (addr < 0x2000) {
            gb.ramEnabled = (value & 0x0F) === 0x0A;
        } else if (addr < 0x4000) {
            gb.romBank = value & 0x7F;
            if (gb.romBank === 0) {
                gb.romBank = 1;
            }
        } else if (addr < 0x6000) {
            if (gb.bankingMode === 0) {
                gb.romBank = (gb.romBank & 0x1F) | ((value & 0x03) << 5);
            } else {
                gb.ramBank = value & 0x03;
            }
        } else {
            gb.bankingMode = value & 0x01;
        }
    }
}

export { GenericMapper };
