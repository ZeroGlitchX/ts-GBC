import { hashBytes, type State } from './saveState.js';

import { compatibilityBoot } from './bootRoms.js';
import { GameboyHeader } from './gameboyHeader.js';
import { parseGbxFooter, type GbxFooter } from './gbxFooter.js';
import { MapperType, type MapperKind } from './mappers/mapperTypes.js';

export interface CartridgeClock {
    readonly dirty: boolean;
    resetLatch(): void;
    syncState(state: State): void;
    restore(data: string): void;
    serialize(): string;
    markSaved(): void;
}

export interface CartridgeBattery {
    readonly title: string;
    readonly ram: Uint8Array | null;
    readonly rtc: CartridgeClock | null;
    ramDirty: boolean;
}

export interface BatteryStore {
    load(battery: CartridgeBattery): void;
    save(battery: CartridgeBattery): boolean;
}

export function prepareCartridge(bytes: Uint8Array, colorConsole = false) {
    const { romData, footer: gbxFooter } = parseGbxFooter(bytes);
    const header = new GameboyHeader(romData);
    const banking = resolveCartType(romData, header, gbxFooter);
    let cartRamSize = header.getCartRamSize();
    if (banking.cartType !== header.cartType) {
        if (banking.cartType === 0x05 || banking.cartType === 0x06) cartRamSize = 0x200;
        if (banking.cartType === 0x22) cartRamSize = 0x100;
    }
    if (gbxFooter?.ramSize) cartRamSize = gbxFooter.ramSize;

    // Reject impossible footer sizes before allocating or replacing the active game.
    // The largest supported controller addresses 512 ROM banks and 16 RAM banks.
    if ((gbxFooter?.romSize ?? 0) > 512 * 0x4000 || cartRamSize > 16 * 0x2000) {
        throw new RangeError('GBX memory size exceeds the supported cartridge address space');
    }
    const romBytes = Math.max(romData.length, gbxFooter?.romSize ?? 0);
    const prgRom = new Uint8Array(Math.ceil(romBytes / 0x4000) * 0x4000);
    prgRom.set(romData);

    const cgbMode = header.isCgbCompatible();
    const colorHardware = colorConsole || cgbMode;
    const compatibility = colorHardware && !cgbMode ? compatibilityBoot(romData) : null;
    const workRam = new Uint8Array(colorHardware ? 0x8000 : 0x2000);
    const videoRam = new Uint8Array(colorHardware ? 0x4000 : 0x2000);
    return {
        romHash: hashBytes(prgRom).toString(16),
        ...banking, header, gbxFooter, cgbMode, colorHardware, compatibility, prgRom, prgRomSize: prgRom.length,
        cartRamSize, cartRam: cartRamSize ? new Uint8Array(cartRamSize) : null,
        hasBattery: header.hasBattery() || !!gbxFooter?.hasBattery,
        workRam, workRamSize: workRam.length, videoRam, videoRamSize: videoRam.length
    };
}

function resolveCartType(romData: Uint8Array, header: GameboyHeader, footer: GbxFooter | null) {
    let cartType = header.cartType;
    let isMbc1m = false;
    let unsupportedMapperId: string | null = null;
    let mapperType: MapperKind = mapperTypeFromCartType(cartType);

    if (footer && footer.mapperId) {
        const mapped = mapGbxMapper(footer);
        if (mapped) {
            cartType = mapped.cartType;
            mapperType = mapped.mapperType;
            isMbc1m = mapped.isMbc1m;
        } else {
            unsupportedMapperId = footer.mapperId;
        }
    }

    if ((cartType === 0x01 || cartType === 0x02 || cartType === 0x03) &&
        detectMbc1m(romData)) {
        isMbc1m = true;
        mapperType = MapperType.Mbc1;
    }

    const isM161 = cartType === 0x10 && header.getCartName() === 'TETRIS SET';
    if (isM161) {
        cartType = 0x01;
        mapperType = MapperType.Mbc1;
    }

    return { cartType, mapperType, isMbc1m, unsupportedMapperId, isM161 };
}

function mapperTypeFromCartType(cartType: number) {
    if (cartType === 0x00 || cartType === 0x08 || cartType === 0x09) {
        return MapperType.Rom;
    }
    if (cartType >= 0x01 && cartType <= 0x03) {
        return MapperType.Mbc1;
    }
    if (cartType === 0x05 || cartType === 0x06) {
        return MapperType.Mbc2;
    }
    if (cartType >= 0x0B && cartType <= 0x0D) {
        return MapperType.Mmm01;
    }
    if (cartType >= 0x0F && cartType <= 0x13) {
        return MapperType.Mbc3;
    }
    if (cartType >= 0x19 && cartType <= 0x1E) {
        return MapperType.Mbc5;
    }
    return MapperType.Unknown;
}

function mapGbxMapper(footer: GbxFooter) {
    const mapperId = footer.mapperId;
    if (!mapperId) {
        return null;
    }

    switch (mapperId) {
        case 'ROM':
            return { cartType: 0x00, mapperType: MapperType.Rom, isMbc1m: false };
        case 'MBC1':
            return { cartType: 0x01, mapperType: MapperType.Mbc1, isMbc1m: false };
        case 'MB1M':
            return { cartType: 0x01, mapperType: MapperType.Mbc1, isMbc1m: true };
        case 'MBC2':
            return { cartType: 0x05, mapperType: MapperType.Mbc2, isMbc1m: false };
        case 'MBC3': {
            if (footer.hasRtc && footer.hasBattery) {
                return { cartType: 0x10, mapperType: MapperType.Mbc3, isMbc1m: false };
            }
            if (footer.hasRtc) {
                return { cartType: 0x0F, mapperType: MapperType.Mbc3, isMbc1m: false };
            }
            if (footer.hasBattery) {
                return { cartType: 0x13, mapperType: MapperType.Mbc3, isMbc1m: false };
            }
            return { cartType: 0x11, mapperType: MapperType.Mbc3, isMbc1m: false };
        }
        case 'MBC5':
            return { cartType: footer.hasRumble ? 0x1C : 0x19, mapperType: MapperType.Mbc5, isMbc1m: false };
        case 'WISD':
            return { cartType: 0x00, mapperType: MapperType.WisdomTree, isMbc1m: false };
        case 'MMM1':
            return { cartType: 0x0B, mapperType: MapperType.Mmm01, isMbc1m: false };
        default:
            return null;
    }
}

function detectMbc1m(romData: Uint8Array) {
    if (!romData || romData.length <= 0x40134) {
        return false;
    }
    for (let i = 0; i < 0x30; i++) {
        if (romData[0x0104 + i] !== romData[0x40104 + i]) {
            return false;
        }
    }
    return true;
}
