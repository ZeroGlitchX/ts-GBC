const MapperType = Object.freeze({
    Rom: 'ROM',
    Mbc1: 'MBC1',
    Mbc2: 'MBC2',
    Mbc3: 'MBC3',
    Mbc5: 'MBC5',
    Mmm01: 'MMM01',
    WisdomTree: 'WISDOM_TREE',
    Gbs: 'GBS',
    Unknown: 'UNKNOWN'
});

export type MapperKind = typeof MapperType[keyof typeof MapperType];

export { MapperType };
