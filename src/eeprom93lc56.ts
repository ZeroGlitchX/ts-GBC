const Mode = Object.freeze({
    Idle: 0,
    Command: 1,
    ReadCommand: 2,
    WriteCommand: 3,
    WriteAllCommand: 4
});

class Eeprom93Lc56 {
    private _ram: Uint8Array | null = null;
    private _mode: typeof Mode[keyof typeof Mode] = Mode.Idle;
    private _chipSelect = false;
    private _clk = false;
    private _dataIn = 0;
    private _writeEnabled = false;
    private _commandId = 0;
    private _bitCount = 0;
    private _readAddress = 0;
    private _readCounter = -1;
    private _writeData = 0;
    private _writeCounter = 0;

    setRam(saveRam: Uint8Array | null) {
        this._ram = saveRam;
    }

    reset() {
        this._mode = Mode.Idle;
        this._chipSelect = false;
        this._clk = false;
        this._dataIn = 0;
        this._writeEnabled = false;
        this._commandId = 0;
        this._bitCount = 0;
        this._readAddress = 0;
        this._readCounter = -1;
        this._writeData = 0;
        this._writeCounter = 0;
    }

    read() {
        const result =
            (this._chipSelect ? 0x80 : 0) |
            (this._clk ? 0x40 : 0) |
            (this._dataIn ? 0x02 : 0);

        if (this._mode === Mode.ReadCommand) {
            if (this._readCounter < 0) {
                return result | 0x01;
            }
            const ram = this._ram;
            const index = (this._readAddress << 1) + (this._readCounter >= 8 ? 0 : 1);
            const byte = ram ? ram[index] : 0xFF;
            return result | ((byte >> (7 - (this._readCounter & 0x07))) & 0x01);
        }

        return result | (this._mode === Mode.Idle ? 1 : 0);
    }

    write(value: number) {
        const prevClk = this._clk;
        const clk = (value & 0x40) !== 0;

        this._dataIn = (value & 0x02) >> 1;
        this._chipSelect = (value & 0x80) !== 0;
        this._clk = clk;

        if (!this._chipSelect) {
            this._mode = Mode.Idle;
            return;
        }

        if (!clk || prevClk) {
            return;
        }

        switch (this._mode) {
            case Mode.Idle:
                if (this._dataIn) {
                    this._mode = Mode.Command;
                    this._commandId = 0;
                    this._bitCount = 0;
                    this._writeCounter = 0;
                    this._writeData = 0;
                    this._readCounter = -1;
                    this._readAddress = 0;
                }
                break;
            case Mode.Command:
                this._commandId = ((this._commandId << 1) | this._dataIn) & 0x3FF;
                this._bitCount += 1;

                if (this._bitCount >= 10) {
                    const id = this._commandId >> 6;

                    if ((id & 0x0C) === 0x08) {
                        this._mode = Mode.ReadCommand;
                        this._readAddress = this._commandId & 0x7F;
                    } else if ((id & 0x0C) === 0x04) {
                        this._mode = Mode.WriteCommand;
                    } else if ((id & 0x0C) === 0x0C) {
                        if (this._writeEnabled && this._ram) {
                            const addr = this._commandId & 0x7F;
                            this._ram[addr << 1] = 0xFF;
                            this._ram[(addr << 1) + 1] = 0xFF;
                        }
                        this._mode = Mode.Idle;
                    } else if ((id & 0x0F) === 0x00) {
                        this._writeEnabled = false;
                        this._mode = Mode.Idle;
                    } else if ((id & 0x0F) === 0x03) {
                        this._writeEnabled = true;
                        this._mode = Mode.Idle;
                    } else if ((id & 0x0F) === 0x02) {
                        if (this._writeEnabled && this._ram) {
                            this._ram.fill(0xFF);
                        }
                        this._mode = Mode.Idle;
                    } else if ((id & 0x0F) === 0x01) {
                        this._mode = Mode.WriteAllCommand;
                    }
                }
                break;
            case Mode.ReadCommand:
                this._readCounter += 1;
                if (this._readCounter === 16) {
                    this._readAddress = (this._readAddress + 1) & 0x7F;
                    this._readCounter = 0;
                    this._mode = Mode.Idle;
                }
                break;
            case Mode.WriteAllCommand:
            case Mode.WriteCommand:
                this._writeData = ((this._writeData << 1) | this._dataIn) & 0xFFFF;
                this._writeCounter += 1;

                if (this._writeCounter >= 16) {
                    if (this._writeEnabled && this._ram) {
                        if (this._mode === Mode.WriteAllCommand) {
                            for (let i = 0; i < 0x80; i++) {
                                this._ram[i << 1] = this._writeData & 0xFF;
                                this._ram[(i << 1) + 1] = (this._writeData >> 8) & 0xFF;
                            }
                        } else {
                            const addr = this._commandId & 0x7F;
                            this._ram[addr << 1] = this._writeData & 0xFF;
                            this._ram[(addr << 1) + 1] = (this._writeData >> 8) & 0xFF;
                        }
                    }
                    this._mode = Mode.Idle;
                }
                break;
        }
    }
}

export { Eeprom93Lc56 };
