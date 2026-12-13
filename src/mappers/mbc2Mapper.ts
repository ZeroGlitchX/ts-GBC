import { BaseMapper } from './baseMapper.js';

class Mbc2Mapper extends BaseMapper {
    getRomAddress(addr: number) {
        if (addr < 0x4000) {
            return addr;
        }
        return (this.gameboy.romBank * 0x4000) + (addr & 0x3FFF);
    }

    isRamEnabled() {
        return !!this.gameboy.ramEnabled;
    }

    readCartRam(addr: number) {
        const gb = this.gameboy;
        if (!gb.cartRam || gb.cartRamSize === 0) {
            return 0xFF;
        }
        if (!this.isRamEnabled()) {
            return 0xFF;
        }
        const index = addr & 0x01FF;
        return (gb.cartRam[index] | 0xF0) & 0xFF;
    }

    writeCartRam(addr: number, value: number) {
        const gb = this.gameboy;
        if (!gb.cartRam || gb.cartRamSize === 0) {
            return false;
        }
        if (!this.isRamEnabled()) {
            return false;
        }
        const index = addr & 0x01FF;
        const nibble = value & 0x0F;
        if (gb.cartRam[index] === nibble) return false;
        gb.cartRam[index] = nibble;
        return true;
    }

    writeMbc(addr: number, value: number) {
        const gb = this.gameboy;
        if ((addr & 0x0100) === 0) {
            gb.ramEnabled = (value & 0x0F) === 0x0A;
        } else {
            let bank = value & 0x0F;
            if (bank === 0) {
                bank = 1;
            }
            gb.romBank = bank;
        }
    }
}

export { Mbc2Mapper };
