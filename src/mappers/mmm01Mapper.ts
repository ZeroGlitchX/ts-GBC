import { BaseMapper } from './baseMapper.js';

class Mmm01Mapper extends BaseMapper {
    getRomAddress(addr: number) {
        const gb = this.gameboy;
        if (!gb.mmm01Locked) {
            const base = Math.max(0, gb.prgRomSize - 0x8000);
            return base + (addr & 0x7FFF);
        }
        const bank = addr < 0x4000
            ? gb.mmm01OuterPrgBank
            : (gb.mmm01OuterPrgBank + gb.mmm01PrgBank);
        return (bank * 0x4000) + (addr & 0x3FFF);
    }

    isRamEnabled() {
        return !!this.gameboy.mmm01RamEnabled;
    }

    getActiveRamBank() {
        return this.gameboy.mmm01RamBank & 0xFF;
    }

    writeMbc(addr: number, value: number) {
        const gb = this.gameboy;
        switch (addr & 0x6000) {
            case 0x0000:
                if (gb.mmm01Locked) {
                    gb.mmm01RamEnabled = (value & 0x0F) === 0x0A;
                } else {
                    gb.mmm01Locked = true;
                }
                break;
            case 0x2000:
                if (gb.mmm01Locked) {
                    gb.mmm01PrgBank = value;
                } else {
                    gb.mmm01OuterPrgBank = value;
                }
                break;
            case 0x4000:
                if (gb.mmm01Locked) {
                    gb.mmm01RamBank = value;
                }
                break;
            case 0x6000:
                break;
        }
    }
}

export { Mmm01Mapper };
