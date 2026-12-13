import { BaseMapper } from './baseMapper.js';

class WisdomTreeMapper extends BaseMapper {
    getRomAddress(addr: number) {
        const bank = this.gameboy.wisdomTreeBank & 0x0F;
        return (bank * 0x8000) + (addr & 0x7FFF);
    }

    isRamEnabled() {
        return !!this.gameboy.ramEnabled;
    }

    writeMbc(addr: number) {
        if (addr < 0x4000) {
            this.gameboy.wisdomTreeBank = addr & 0x0F;
        }
    }
}

export { WisdomTreeMapper };
