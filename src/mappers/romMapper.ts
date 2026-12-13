import { BaseMapper } from './baseMapper.js';

class RomMapper extends BaseMapper {
    isRamEnabled() {
        return !!this.gameboy.ramEnabled;
    }
}

export { RomMapper };
