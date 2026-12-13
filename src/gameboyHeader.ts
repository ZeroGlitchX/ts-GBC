// Cartridge types that have battery backup
const BATTERY_CART_TYPES = [
    0x03, 0x06, 0x09, 0x0D,
    0x0F, 0x10, 0x13, 0x1B,
    0x1E, 0x22, 0xFF
];

// ROM header offset
const HEADER_OFFSET = 0x134;

/**
 * GameBoy ROM Header structure
 * Located at 0x0134-0x014F in ROM
 */
export class GameboyHeader {
    readonly title: string;
    readonly manufacturerCode: string;
    readonly cgbFlag: number;
    readonly licenseeCode: string;
    readonly sgbFlag: number;
    readonly cartType: number;
    readonly romSizeCode: number;
    readonly ramSizeCode: number;
    readonly destCode: number;
    readonly oldLicenseeCode: number;
    readonly maskRomVersion: number;

    constructor(romData: Uint8Array) {
        if (romData.length < HEADER_OFFSET + 25) {
            throw new Error('ROM too small to contain valid header');
        }

        const headerData = romData.subarray(HEADER_OFFSET, HEADER_OFFSET + 25);

        // Title: 0x134-0x13E (11 bytes, may be less on CGB games)
        this.title = this.decodeTitle(headerData.subarray(0, 11));

        // Manufacturer code: 0x13F-0x142 (4 bytes, CGB only)
        this.manufacturerCode = String.fromCharCode(...headerData.subarray(11, 15)).replace(/\0/g, '');

        // CGB flag: 0x143
        this.cgbFlag = headerData[15];

        // New licensee code: 0x144-0x145
        this.licenseeCode = String.fromCharCode(headerData[16], headerData[17]);

        // SGB flag: 0x146
        this.sgbFlag = headerData[18];

        // Cartridge type: 0x147
        this.cartType = headerData[19];

        // ROM size: 0x148
        this.romSizeCode = headerData[20];

        // RAM size: 0x149
        this.ramSizeCode = headerData[21];

        // Destination code: 0x14A (0 = Japan, 1 = Overseas)
        this.destCode = headerData[22];

        // Old licensee code: 0x14B
        this.oldLicenseeCode = headerData[23];

        // Mask ROM version: 0x14C
        this.maskRomVersion = headerData[24];
    }

    decodeTitle(bytes: Uint8Array) {
        let title = '';
        for (let i = 0; i < bytes.length; i++) {
            if (bytes[i] === 0) break;
            title += String.fromCharCode(bytes[i]);
        }
        return title.trim();
    }

    /**
     * Get cartridge RAM size in bytes
     */
    getCartRamSize() {
        // MBC2 has 512x4bits of cart RAM
        if (this.cartType === 5 || this.cartType === 6) {
            return 0x200;
        }

        // MBC7 has a 256-byte EEPROM
        if (this.cartType === 0x22) {
            return 0x100;
        }

        switch (this.ramSizeCode) {
            case 0: return 0;
            case 1: return 0x800;    // 2KB
            case 2: return 0x2000;   // 8KB
            case 3: return 0x8000;   // 32KB (4 banks)
            case 4: return 0x20000;  // 128KB (16 banks)
            case 5: return 0x10000;  // 64KB (8 banks)
            default: return 0;
        }
    }

    /**
     * Get ROM size in bytes
     */
    getRomSize() {
        return 0x8000 << this.romSizeCode; // 32KB * 2^code
    }

    /**
     * Check if cartridge has battery backup
     */
    hasBattery() {
        return BATTERY_CART_TYPES.includes(this.cartType);
    }

    /**
     * Check if ROM is CGB compatible
     */
    isCgbCompatible() {
        return (this.cgbFlag & 0x80) !== 0;
    }

    /**
     * Check if ROM is CGB exclusive
     */
    isCgbExclusive() {
        return (this.cgbFlag & 0xC0) === 0xC0;
    }

    /**
     * Check if ROM supports SGB
     */
    isSgbSupported() {
        return this.sgbFlag === 0x03;
    }

    /**
     * Get cart type name
     */
    getCartTypeName() {
        return GameboyHeader.getCartTypeName(this.cartType);
    }

    getCartName() {
        return this.title;
    }

    static getCartTypeName(cartType: number) {
        const types: Record<number, string> = {
            0x00: 'ROM ONLY',
            0x01: 'MBC1',
            0x02: 'MBC1+RAM',
            0x03: 'MBC1+RAM+BATTERY',
            0x05: 'MBC2',
            0x06: 'MBC2+BATTERY',
            0x08: 'ROM+RAM',
            0x09: 'ROM+RAM+BATTERY',
            0x0B: 'MMM01',
            0x0C: 'MMM01+RAM',
            0x0D: 'MMM01+RAM+BATTERY',
            0x0F: 'MBC3+TIMER+BATTERY',
            0x10: 'MBC3+TIMER+RAM+BATTERY',
            0x11: 'MBC3',
            0x12: 'MBC3+RAM',
            0x13: 'MBC3+RAM+BATTERY',
            0x19: 'MBC5',
            0x1A: 'MBC5+RAM',
            0x1B: 'MBC5+RAM+BATTERY',
            0x1C: 'MBC5+RUMBLE',
            0x1D: 'MBC5+RUMBLE+RAM',
            0x1E: 'MBC5+RUMBLE+RAM+BATTERY',
            0x20: 'MBC6',
            0x22: 'MBC7+SENSOR+RUMBLE+RAM+BATTERY',
            0xFC: 'POCKET CAMERA',
            0xFD: 'BANDAI TAMA5',
            0xFE: 'HuC3',
            0xFF: 'HuC1+RAM+BATTERY'
        };
        return types[cartType] || `Unknown (0x${cartType.toString(16).toUpperCase()})`;
    }
}
