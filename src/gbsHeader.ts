const GBS_SIGNATURE = 'GBS';
const GBS_HEADER_SIZE = 0x70;

function readAscii(data: Uint8Array, offset: number, length: number) {
    let out = '';
    for (let i = 0; i < length; i++) {
        const value = data[offset + i];
        if (value === 0) break;
        out += String.fromCharCode(value);
    }
    return out.trim();
}

function readFixedAscii(data: Uint8Array, offset: number, length: number) {
    let out = '';
    for (let i = 0; i < length; i++) {
        out += String.fromCharCode(data[offset + i]);
    }
    return out;
}

function readLittleEndian16(data: Uint8Array, offset: number) {
    return data[offset] | (data[offset + 1] << 8);
}

function parseGbsHeader(romData: Uint8Array) {
    if (!romData || romData.length < GBS_HEADER_SIZE) {
        return null;
    }

    const signature = readFixedAscii(romData, 0, 3);
    if (signature !== GBS_SIGNATURE) {
        return null;
    }

    return {
        signature,
        version: romData[3],
        trackCount: romData[4],
        firstTrack: romData[5],
        loadAddress: readLittleEndian16(romData, 6),
        initAddress: readLittleEndian16(romData, 8),
        playAddress: readLittleEndian16(romData, 10),
        stackPointer: readLittleEndian16(romData, 12),
        timerModulo: romData[14],
        timerControl: romData[15],
        title: readAscii(romData, 16, 32),
        author: readAscii(romData, 48, 32),
        copyright: readAscii(romData, 80, 32)
    };
}

export { parseGbsHeader };
