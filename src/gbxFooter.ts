const GBX_SIGNATURE = 'GBX!';
const GBX_FOOTER_SIZE = 0x40;
const GBX_METADATA_SIZE = 0x10;

function readBigEndian(data: Uint8Array, offset: number) {
    return (
        (data[offset] << 24) |
        (data[offset + 1] << 16) |
        (data[offset + 2] << 8) |
        data[offset + 3]
    ) >>> 0;
}

function readAscii(data: Uint8Array, offset: number, length: number) {
    let out = '';
    for (let i = 0; i < length; i++) {
        out += String.fromCharCode(data[offset + i]);
    }
    return out;
}

function parseGbxFooter(romData: Uint8Array) {
    if (!romData || romData.length < GBX_FOOTER_SIZE) {
        return { romData, footer: null };
    }

    const metadataOffset = romData.length - GBX_METADATA_SIZE;
    const footerSize = readBigEndian(romData, metadataOffset);
    const majorVersion = readBigEndian(romData, metadataOffset + 4);
    const minorVersion = readBigEndian(romData, metadataOffset + 8);
    const signature = readAscii(romData, metadataOffset + 12, 4);

    if (signature !== GBX_SIGNATURE || majorVersion !== 1 || footerSize !== GBX_FOOTER_SIZE) {
        return { romData, footer: null };
    }

    const footerOffset = romData.length - footerSize;
    if (footerOffset < 0) {
        return { romData, footer: null };
    }

    const mapperId = readAscii(romData, footerOffset, 4).replace(/\0/g, '');
    const hasBattery = romData[footerOffset + 4] !== 0;
    const hasRumble = romData[footerOffset + 5] !== 0;
    const hasRtc = romData[footerOffset + 6] !== 0;

    const romSize = readBigEndian(romData, footerOffset + 8);
    const ramSize = readBigEndian(romData, footerOffset + 12);

    const mapperVariables: number[] = [];
    let offset = footerOffset + 16;
    for (let i = 0; i < 8; i++) {
        mapperVariables.push(readBigEndian(romData, offset));
        offset += 4;
    }

    const footer = {
        mapperId,
        hasBattery,
        hasRumble,
        hasRtc,
        romSize,
        ramSize,
        mapperVariables,
        majorVersion,
        minorVersion
    };

    return { romData: romData.slice(0, footerOffset), footer };
}

export type GbxFooter = NonNullable<ReturnType<typeof parseGbxFooter>['footer']>;

export { parseGbxFooter };
