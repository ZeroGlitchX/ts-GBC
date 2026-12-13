import type { BaseMapper, MapperOptions, MapperState } from './baseMapper.js';
import { MapperType } from './mapperTypes.js';
import { RomMapper } from './romMapper.js';
import { Mbc1Mapper } from './mbc1Mapper.js';
import { Mbc2Mapper } from './mbc2Mapper.js';
import { Mbc3Mapper } from './mbc3Mapper.js';
import { Mbc5Mapper } from './mbc5Mapper.js';
import { Mmm01Mapper } from './mmm01Mapper.js';
import { WisdomTreeMapper } from './wisdomTreeMapper.js';
import { GbsMapper } from './gbsMapper.js';
import { GenericMapper } from './genericMapper.js';

function createMapper(gameboy: MapperState, options: MapperOptions = {}, now?: () => number): BaseMapper {
    const mapperType = options.mapperType;
    const baseOptions = {
        cartType: options.cartType,
        mapperType: mapperType
    };

    switch (mapperType) {
        case MapperType.Rom:
            return new RomMapper(gameboy, baseOptions);
        case MapperType.Mbc1:
            return new Mbc1Mapper(gameboy, { ...baseOptions, isMbc1m: options.isMbc1m });
        case MapperType.Mbc2:
            return new Mbc2Mapper(gameboy, baseOptions);
        case MapperType.Mbc3:
            return new Mbc3Mapper(gameboy, baseOptions, now);
        case MapperType.Mbc5:
            return new Mbc5Mapper(gameboy, baseOptions);
        case MapperType.Mmm01:
            return new Mmm01Mapper(gameboy, baseOptions);
        case MapperType.WisdomTree:
            return new WisdomTreeMapper(gameboy, baseOptions);
        case MapperType.Gbs:
            return new GbsMapper(gameboy, baseOptions);
        case MapperType.Unknown:
        default:
            return new GenericMapper(gameboy, baseOptions);
    }
}

export { createMapper };
