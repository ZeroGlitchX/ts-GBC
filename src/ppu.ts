import type { State } from './saveState.js';

/**
 * GameBoy Color PPU (Pixel Processing Unit)
 * Handles all graphics rendering
 * Reference: Mesen2 emulator by SourMesen
 */

// PPU Modes
const PpuMode = Object.freeze({
    HBlank: 0,
    VBlank: 1,
    OamEvaluation: 2,
    Drawing: 3,
    NoIrq: 4
});

type IrqMode = typeof PpuMode[keyof typeof PpuMode];
type LcdMode = Exclude<IrqMode, typeof PpuMode.NoIrq>;

interface PpuBus {
    readonly spriteRam: Uint8Array;
    readonly videoRam: Uint8Array;
    readonly videoRamSize: number;
    readonly colorHardware: boolean;
    readonly bootRomEnabled: boolean;
    isCgb(): boolean;
    requestInterrupt(source: number): void;
}

// PPU Status flags (STAT register bits 3-6)
const StatFlags = Object.freeze({
    CoincidenceIrq: 0x40,  // Bit 6: LYC=LY interrupt
    OamIrq: 0x20,          // Bit 5: Mode 2 OAM interrupt
    VBlankIrq: 0x10,       // Bit 4: Mode 1 VBlank interrupt
    HBlankIrq: 0x08        // Bit 3: Mode 0 HBlank interrupt
});

// LCD dimensions and timing (Nintendo Game Boy Programming Manual, ch. 2, LCD Screen)
const SCREEN_WIDTH = 160;
const SCREEN_HEIGHT = 144;
const SCANLINE_COUNT = 154;
const CYCLES_PER_SCANLINE = 456;

// OAM constants
const MAX_SPRITES_PER_LINE = 10;

// FIFO entry structure
class FifoEntry {
    color = 0;
    attributes = 0;
    index = 0;

    reset() {
        this.color = 0;
        this.attributes = 0;
        this.index = 0;
    }
}

// Pixel FIFO
class PixelFifo {
    position = 0;
    size = 0;
    content = Array.from({ length: 8 }, () => new FifoEntry());

    reset() {
        this.position = 0;
        this.size = 0;
        for (const entry of this.content) {
            entry.reset();
        }
    }

    pop() {
        this.content[this.position].color = 0;
        this.position = (this.position + 1) & 0x07;
        this.size--;
    }
}

// Tile/Sprite Fetcher
class Fetcher {
    addr = 0;
    attributes = 0;
    step = 0;
    lowByte = 0;
    highByte = 0;

    reset() {
        this.addr = 0;
        this.attributes = 0;
        this.step = 0;
        this.lowByte = 0;
        this.highByte = 0;
    }
}

/**
 * GameBoy PPU Class
 */
class GbPpu {
    private _gameboy!: PpuBus;

    // Double buffering
    private readonly _outputBuffers = [
        new Uint16Array(SCREEN_WIDTH * SCREEN_HEIGHT),
        new Uint16Array(SCREEN_WIDTH * SCREEN_HEIGHT)
    ];
    private _currentBuffer = 0;
    private _frameBuffer = this._outputBuffers[0];
    private _displayBuffer = this._frameBuffer;

    // Keep the final shade and which DMG register produced it. RGB alone
    // cannot distinguish equal colors from BGP, OBP0 and OBP1 when recoloring.
    private shadeBuffers: Uint8Array[] | null = null;
    private writingShades: Uint8Array | null = null;
    private completedShades: Uint8Array | null = null;

    // PPU State
    scanline = 0;
    cycle = 0;
    mode: LcdMode = PpuMode.HBlank;
    irqMode: IrqMode = PpuMode.HBlank;

    // LCD registers
    ly = 0;              // Current scanline (0xFF44)
    lyCompare = 0;       // LY compare (0xFF45)
    lyForCompare = 0;    // Internal LY for coincidence check
    lyCoincidenceFlag = false;

    control = 0;         // LCDC (0xFF40)
    status = 0;          // STAT (0xFF41)
    scrollX = 0;         // SCX (0xFF43)
    scrollY = 0;         // SCY (0xFF42)
    windowX = 0;         // WX (0xFF4B)
    windowY = 0;         // WY (0xFF4A)

    // LCDC decoded flags
    lcdEnabled = false;
    windowTilemapSelect = false;
    windowEnabled = false;
    bgTileSelect = false;
    bgTilemapSelect = false;
    largeSprites = false;
    spritesEnabled = false;
    bgEnabled = true;

    // DMG Palettes
    bgPalette = 0xFC;    // BGP (0xFF47)
    objPalette0 = 0xFF;  // OBP0 (0xFF48)
    objPalette1 = 0xFF;  // OBP1 (0xFF49)

    // CGB Palettes (32 colors each = 64 bytes)
    cgbBgPalettes = new Uint16Array(32);
    cgbObjPalettes = new Uint16Array(32);
    cgbBgPalPosition = 0;
    cgbBgPalAutoInc = false;
    cgbObjPalPosition = 0;
    cgbObjPalAutoInc = false;
    cgbVramBank = 0;
    cgbEnabled = false;

    // STAT IRQ flag
    statIrqFlag = false;

    // Frame counter
    frameCount = 0;

    // Internal state
    idleCycles = 0;
    drawnPixels = 0;
    fetchColumn = 0;
    fetchWindow = false;
    windowCounter = -1;
    wyEnableFlag = false;
    private pendingWindowStart = false;

    // Sprite evaluation
    fetchSprite = -1;
    spriteCount = 0;
    // One bit per selected OAM slot, indexed by the hardware X coordinate.
    private readonly spritesAtX = new Uint16Array(SCREEN_WIDTH + 8);
    spriteY = new Uint8Array(MAX_SPRITES_PER_LINE);
    spriteIndexes = new Uint8Array(MAX_SPRITES_PER_LINE);

    // FIFOs and Fetchers
    bgFifo = new PixelFifo();
    oamFifo = new PixelFifo();
    bgFetcher = new Fetcher();
    oamFetcher = new Fetcher();

    // Access blocking flags
    oamReadBlocked = false;
    oamWriteBlocked = false;
    vramReadBlocked = false;
    vramWriteBlocked = false;

    // LCD state
    lcdDisabled = true;
    isFirstFrame = true;
    forceBlankFrame = true;
    rendererIdle = false;

    /**
     * Initialize PPU with gameboy reference
     */
    init(gameboy: PpuBus) {
        this._gameboy = gameboy;
        this.cgbEnabled = gameboy.isCgb() || (gameboy.colorHardware && gameboy.bootRomEnabled);
        if (gameboy.colorHardware && !gameboy.isCgb()) {
            this.shadeBuffers ??= this._outputBuffers.map(frame => new Uint8Array(frame.length));
        } else {
            this.shadeBuffers = null;
        }
        this.reset();
    }

    /**
     * Reset PPU state
     */
    reset() {
        this.scanline = 0;
        this.cycle = 0;
        this.cgbVramBank = 0;
        this.mode = PpuMode.HBlank;
        this.irqMode = PpuMode.HBlank;
        this.ly = 0;
        this.lyForCompare = 0;
        this.lyCoincidenceFlag = false;
        this.frameCount = 0;
        this.idleCycles = 0;
        this.drawnPixels = 0;
        this.windowCounter = -1;
        this.wyEnableFlag = false;
        this.fetchSprite = -1;
        this.spriteCount = 0;
        this.spritesAtX.fill(0);
        this.lcdDisabled = true;
        this.isFirstFrame = true;
        this.forceBlankFrame = true;
        this.rendererIdle = false;
        this.lcdEnabled = false;
        this.statIrqFlag = false;

        this.bgFifo.reset();
        this.oamFifo.reset();
        this.bgFetcher.reset();
        this.oamFetcher.reset();

        this.oamReadBlocked = false;
        this.oamWriteBlocked = false;
        this.vramReadBlocked = false;
        this.vramWriteBlocked = false;

        this.cgbBgPalettes.fill(0x7fff);
        this.cgbObjPalettes.fill(0x7fff);
        this.cgbBgPalPosition = this.cgbObjPalPosition = 0;
        this.cgbBgPalAutoInc = this.cgbObjPalAutoInc = false;
        this.writingShades = this.completedShades = this.shadeBuffers?.[this._currentBuffer] ?? null;
        this.writingShades?.fill(12); // Explicit white blanking, independent of palette.
        this.updateDmgPalette();

        // Clear frame buffer
        this._frameBuffer.fill(0x7FFF);
        this._displayBuffer = this._frameBuffer;
    }

    // With the boot ROM bypassed the LCD is already running. Start in VBlank
    // on a machine-cycle boundary, without raising a second VBlank interrupt.
    // On DMG, LY already reads zero during the tail of line 153. CGB boot
    // duration varies by cartridge, so use the start of VBlank as a baseline.
    skipBootRom() {
        this.isFirstFrame = this.forceBlankFrame = false;
        const cgb = this._gameboy.colorHardware;
        this.scanline = cgb ? SCREEN_HEIGHT : SCANLINE_COUNT - 1;
        this.cycle = cgb ? 4 : CYCLES_PER_SCANLINE - 4;
        this.lyForCompare = this.ly = cgb ? SCREEN_HEIGHT : 0;
        this.lyCoincidenceFlag = this.lyCompare === this.ly;
        this.setMode(PpuMode.VBlank);
        this.updateStatIrq();
    }

    /**
     * Get output buffer for rendering
     */
    getOutputBuffer() {
        return this._frameBuffer;
    }

    // Matches the last completed RGB555 buffer, even when a new line is in progress.
    get displayShades() { return this.completedShades; }

    getDisplayBuffer() {
        return this._displayBuffer;
    }

    /**
     * Execute PPU cycles
     */
    exec(cycles = 1) {
        if (this.lcdDisabled) {
            return;
        }

        // A bus access can end inside an idle interval. Its dots have no fetch or IRQ work.
        if (cycles > 0 && cycles <= this.idleCycles) {
            this.cycle += cycles;
            this.idleCycles -= cycles;
            return;
        }

        // Stay inside one bus access. In the middle of mode 2 only odd dots
        // sample OAM. Stop short of the VRAM access change at dot 80.
        const end = this.cycle + cycles;
        if (cycles > 1 && this.mode === PpuMode.OamEvaluation && this.cycle >= 5 && end < 80) {
            for (let dot = (this.cycle + 1) | 1; dot <= end; dot += 2) {
                this.runSpriteEvaluation(dot);
            }
            this.cycle = end;
            return;
        }
        // At most one pixel leaves the FIFO per dot. If this access cannot
        // reach HBlank, keep every fetch but skip the mode and STAT checks.
        if (cycles > 1 && this.mode === PpuMode.Drawing && !this.rendererIdle &&
            this.drawnPixels + cycles < SCREEN_WIDTH && end < CYCLES_PER_SCANLINE) {
            for (let i = 0; i < cycles; i++) this.runDrawCycle();
            this.cycle = end;
            return;
        }

        for (let i = 0; i < cycles; i++) {
            this.cycle++;
            if (this.idleCycles > 0) {
                this.idleCycles--;
                continue;
            }

            this.execCycle();
        }
    }

    /**
     * Execute single PPU cycle
     */
    execCycle() {
        const oldMode = this.irqMode;

        if (this.scanline < SCREEN_HEIGHT) {
            if (this.scanline === 0 && this.isFirstFrame) {
                this.processFirstScanline();
            } else {
                this.processVisibleScanline();
            }
        } else {
            this.processVblankScanline();
        }

        // Run mode-specific operations
        if (this.mode === PpuMode.Drawing) {
            this.runDrawCycle();
            if (this.drawnPixels === SCREEN_WIDTH) {
                this.irqMode = PpuMode.HBlank;
                this.idleCycles = CYCLES_PER_SCANLINE - this.cycle - 1;

                this.oamReadBlocked = false;
                this.oamWriteBlocked = false;
                this.vramReadBlocked = false;
                this.vramWriteBlocked = false;

                this.setMode(PpuMode.HBlank);
            }
        } else if (this.mode === PpuMode.OamEvaluation && (this.cycle & 1)) {
            this.runSpriteEvaluation(this.cycle);
        }

        // Update STAT interrupt
        const coincidenceFlag = this.lyCompare === this.lyForCompare;
        if (this.irqMode !== oldMode || this.lyCoincidenceFlag !== coincidenceFlag) {
            this.lyCoincidenceFlag = coincidenceFlag;
            this.updateStatIrq();
        }
    }

    /**
     * Process VBlank scanlines (144-153)
     */
    processVblankScanline() {
        switch (this.cycle) {
            case 2:
                if (this.scanline === SCREEN_HEIGHT) {
                    this.irqMode = PpuMode.OamEvaluation;
                }
                break;

            case 4:
                if (this.scanline < 153) {
                    this.lyForCompare = this.scanline;
                    if (this.scanline === SCREEN_HEIGHT) {
                        this.setMode(PpuMode.VBlank);
                        this.irqMode = PpuMode.VBlank;
                        this.windowCounter = -1;
                        this._gameboy.requestInterrupt(0x01); // VBlank IRQ
                        this.sendFrame();
                    }
                }
                break;

            case 6:
                if (this.scanline === 153) { // End of VBlank, prepare for scanline 0
                    this.ly = 0;
                    this.lyForCompare = this.scanline;
                }
                this.lyCoincidenceFlag = (this.ly === this.lyCompare); // Re-evaluate coincidence for new LY
                break;

            case 8:
                if (this.scanline === 153) {
                    this.lyForCompare = -1;
                }
                break;

            case 12:
                if (this.scanline === 153) {
                    this.lyForCompare = 0;
                }
                this.idleCycles = CYCLES_PER_SCANLINE - 12 - 1;
                break;

            case CYCLES_PER_SCANLINE:
                this.cycle = 0;
                this.scanline++;
                this.drawnPixels = 0;

                if (this.scanline === SCANLINE_COUNT) {
                    this.scanline = 0;
                    this.ly = 0;
                    this.lyCoincidenceFlag = (this.ly === this.lyCompare); // Re-evaluate coincidence for new LY
                    this.wyEnableFlag = this.scanline === this.windowY && this.windowEnabled;
                    this.lyForCompare = 0;

                    if (!this.cgbEnabled) {
                        this.setMode(PpuMode.HBlank);
                    }
                } else {
                    this.ly = this.scanline;
                    this.lyCoincidenceFlag = (this.ly === this.lyCompare); // Re-evaluate coincidence for new LY
                    this.lyForCompare = -1;
                }
                break;
        }
    }

    /**
     * Process first scanline after power on
     */
    processFirstScanline() {
        // This function's timing is based on the initial `this.cycle = 7` in updateLcdControl.
        switch (this.cycle) {
            case 87:
                this.oamReadBlocked = true;
                this.oamWriteBlocked = true;
                this.vramReadBlocked = true;
                this.vramWriteBlocked = true;

                this.rendererIdle = true;
                this.setMode(PpuMode.Drawing);
                this.irqMode = PpuMode.Drawing;
                this.resetRenderer();
                this.rendererIdle = true;
                break;

            case 92:
                this.rendererIdle = false;
                break;

            case CYCLES_PER_SCANLINE:
                this.cycle = 0;
                this.scanline++;
                this.wyEnableFlag = this.wyEnableFlag || (this.scanline === this.windowY && this.windowEnabled);
                this.drawnPixels = 0;
                this.ly = this.scanline;
                break;
        }
    }

    /**
     * Process visible scanlines (1-143)
     */
    processVisibleScanline() {
        switch (this.cycle) {
            case 2:
                if (this.scanline > 0) {
                    this.irqMode = PpuMode.OamEvaluation;
                    this.lyForCompare = -1;
                    // LYC=LY check happens in execCycle based on this.ly
                }
                break;

            case 3:
                this.oamReadBlocked = true;
                break;

            case 4:
                if (this.spriteCount) this.spritesAtX.fill(0);
                this.spriteCount = 0;
                this.lyForCompare = this.scanline;
                // LYC=LY check happens in execCycle based on this.ly
                this.oamWriteBlocked = true;
                this.setMode(PpuMode.OamEvaluation);
                this.irqMode = PpuMode.OamEvaluation;
                break;

            case 5:
                this.irqMode = PpuMode.NoIrq;
                break;

            case 80:
                this.oamWriteBlocked = false;
                this.oamReadBlocked = true;
                this.vramReadBlocked = true;
                break;

            case 84:
                this.setMode(PpuMode.Drawing);
                this.irqMode = PpuMode.Drawing;
                this.oamWriteBlocked = true;
                this.vramWriteBlocked = true;
                this.rendererIdle = true;
                break;

            case 89:
                this.resetRenderer();
                this.rendererIdle = false;
                break;

            case CYCLES_PER_SCANLINE:
                this.cycle = 0;
                this.scanline++;
                this.ly = this.scanline;
                this.wyEnableFlag = this.wyEnableFlag || (this.scanline === this.windowY && this.windowEnabled);
                this.drawnPixels = 0;
                if (this.scanline === SCREEN_HEIGHT) {
                    // LYC=LY check happens in execCycle based on this.ly
                    this.lyForCompare = -1;
                }
                break;
        }
    }

    /**
     * Run sprite evaluation during Mode 2
     */
    runSpriteEvaluation(dot: number) {
        if (this.spriteCount >= MAX_SPRITES_PER_LINE) return;

        const spriteIndex = ((dot - 4) >> 1) * 4;
        const oam = this._gameboy.spriteRam;

        const sprY = oam[spriteIndex];
        const sprX = oam[spriteIndex + 1];
        const spriteHeight = this.largeSprites ? 16 : 8;

        const yPos = sprY - 16;
        if (this.scanline >= yPos && this.scanline < yPos + spriteHeight) {
            this.spriteY[this.spriteCount] = sprY;
            if (sprX < this.spritesAtX.length) this.spritesAtX[sprX] |= 1 << this.spriteCount;
            this.spriteIndexes[this.spriteCount] = spriteIndex;
            this.spriteCount++;
        }
    }

    /**
     * Reset renderer for new scanline
     */
    resetRenderer() {
        this.oamFifo.reset();
        this.oamFetcher.step = 0;

        this.bgFifo.reset();
        this.bgFifo.size = 8;
        this.bgFetcher.step = 0;

        this.drawnPixels = -8 - (this.scrollX & 0x07);
        this.fetchSprite = -1;
        this.fetchWindow = false;
        this.pendingWindowStart = false;
        this.fetchColumn = 0;
    }

    /**
     * Run drawing cycle
     */
    runDrawCycle() {
        if (this.rendererIdle) return;

        const matched = this.drawnPixels === this.windowX - 7;
        if (this.wyEnableFlag && (matched || this.pendingWindowStart)) {
            // DMG can enable the window one dot after a WX match. A second
            // match on a tile boundary inserts a transparent BG pixel.
            this.pendingWindowStart = !this.cgbEnabled && matched && !this.windowEnabled;
            if (this.windowEnabled && !this.fetchWindow) {
                this.fetchWindow = true;
                this.fetchColumn = 0;
                this.windowCounter = (this.windowCounter + 1) & 0xff;
                this.bgFetcher.step = 0;
                this.bgFifo.reset();
                // The first fetch begins on the trigger dot. WX=0 with fine
                // scrolling delays it by one dot on the original Game Boy.
                if (!this.cgbEnabled && this.windowX === 0 && (this.scrollX & 7)) return;
            } else if (!this.cgbEnabled && matched && this.drawnPixels >= 0 &&
                       this.bgFetcher.step === 0 && (!this.fetchWindow || this.fetchColumn > 1)) {
                this.outputPixel(0);
                this.drawnPixels++;
                if (this.oamFifo.size > 0) this.oamFifo.pop();
                return;
            }
        }

        // Find and fetch sprites
        if (this.spriteCount && this.fetchSprite < 0) this.findNextSprite();
        if (this.fetchSprite >= 0 && this.bgFetcher.step >= 5 && this.bgFifo.size > 0) {
            // Finish reading the pending plane before the OBJ takes the bus.
            if (this.bgFetcher.step === 5) this.clockTileFetcher();
            this.clockSpriteFetcher();
            return;
        }

        // Output pixel
        if (this.fetchSprite === -1 && this.bgFifo.size > 0) {
            if (this.drawnPixels >= 0) {
                this.outputPixel(this.bgFifo.content[this.bgFifo.position].color);
            }

            this.bgFifo.pop();
            this.drawnPixels++;

            if (this.oamFifo.size > 0) {
                this.oamFifo.pop();
            }
        }

        this.clockTileFetcher();
    }

    /**
     * Output a pixel to the frame buffer
     */
    outputPixel(bgColor: number) {
        const bgEntry = this.bgFifo.content[this.bgFifo.position];
        const sprEntry = this.oamFifo.content[this.oamFifo.position];

        const offset = this.scanline * SCREEN_WIDTH + this.drawnPixels;
        let color;
        let useSprite = false;

        // Determine if sprite should be used
        if (this.spritesEnabled && sprEntry.color !== 0) {
            const spritePriority = !(sprEntry.attributes & 0x80);
            const bgPriority = bgEntry.attributes & 0x80;

            if (!this.bgEnabled || bgColor === 0 || (spritePriority && !bgPriority)) {
                useSprite = true;
            }
        }

        if (useSprite) {
            // Sprite pixel
            if (this.cgbEnabled) {
                const palIndex = sprEntry.color | ((sprEntry.attributes & 0x07) << 2);
                color = this.cgbObjPalettes[palIndex];
            } else {
                const palette = (sprEntry.attributes & 0x10) ? this.objPalette1 : this.objPalette0;
                const colorIndex = (palette >> (sprEntry.color * 2)) & 0x03;
                const palOffset = (sprEntry.attributes & 0x10) ? 4 : 0;
                color = this.cgbObjPalettes[palOffset + colorIndex];
                if (this.writingShades) this.writingShades[offset] = 4 + palOffset + colorIndex;
            }
        } else {
            // Background pixel
            if (this.cgbEnabled) {
                const palIndex = bgColor | ((bgEntry.attributes & 0x07) << 2);
                color = this.cgbBgPalettes[palIndex];
            } else {
                const colorIndex = this.bgEnabled ? ((this.bgPalette >> (bgColor * 2)) & 0x03) : 0;
                color = this.cgbBgPalettes[colorIndex];
                if (this.writingShades) this.writingShades[offset] = colorIndex;
            }
        }

        this._frameBuffer[offset] = color & 0x7FFF;
    }

    /**
     * Find next sprite to fetch
     */
    findNextSprite() {
        const x = this.drawnPixels + 8;
        if (x < 0 || (!this.spritesEnabled && !this.cgbEnabled)) return;
        const slots = this.spritesAtX[x];
        if (!slots) return;
        // Lowest OAM index wins a tie. Keep the other slots for subsequent fetches.
        const first = slots & -slots;
        this.spritesAtX[x] = slots ^ first;
        this.fetchSprite = 31 - Math.clz32(first);
        this.oamFetcher.step = 0;
    }

    /**
     * Clock sprite fetcher
     */
    clockSpriteFetcher() {
        switch (this.oamFetcher.step++) {
            case 1: {
                const oam = this._gameboy.spriteRam;
                const sprAddr = this.spriteIndexes[this.fetchSprite];
                this.oamFetcher.addr = oam[sprAddr + 2] << 4;
                this.oamFetcher.attributes = oam[sprAddr + 3];
                break;
            }

            case 3:
                this.oamFetcher.lowByte = this.lcdReadVram(this.spriteRowAddress());
                break;

            case 5:
                this.oamFetcher.highByte = this.lcdReadVram(this.spriteRowAddress() + 1);
                this.pushSpriteToFifo();
                break;
        }
    }

    // Mode 2 has already selected the sprite. Changing LCDC.2 can still
    // change the row and tile addressed by either of the two plane reads.
    private spriteRowAddress() {
        const attributes = this.oamFetcher.attributes;
        const bank = this.cgbEnabled && (attributes & 8) ? 0x2000 : 0;
        const mask = this.largeSprites ? 15 : 7;
        const row = (this.scanline + 16 - this.spriteY[this.fetchSprite]) & mask;
        const base = this.largeSprites ? this.oamFetcher.addr & ~0x10 : this.oamFetcher.addr;
        return bank | base | (((attributes & 0x40) ? mask - row : row) << 1);
    }

    /**
     * Clock tile fetcher
     */
    clockTileFetcher() {
        switch (this.bgFetcher.step++) {
            case 0:
                if (this.fetchWindow && !this.windowEnabled) {
                    this.fetchWindow = false;
                    this.fetchColumn = (this.drawnPixels + 8 + (this.scrollX & 7)) >> 3;
                }
                break;
            case 1: {
                let tilemapAddr, yOffset, scrollPos;

                if (this.fetchWindow) {
                    tilemapAddr = this.windowTilemapSelect ? 0x1C00 : 0x1800;
                    yOffset = this.windowCounter;
                    scrollPos = this.fetchColumn;
                } else {
                    tilemapAddr = this.bgTilemapSelect ? 0x1C00 : 0x1800;
                    yOffset = (this.scrollY + this.scanline) & 0xFF;
                    scrollPos = (this.fetchColumn + (this.scrollX >> 3)) & 0x1F;
                }

                const row = yOffset >> 3;
                const tileAddr = tilemapAddr + scrollPos + row * 32;
                const index = this.lcdReadVram(tileAddr);
                const attributes = this.cgbEnabled ? this._gameboy.videoRam[tileAddr | 0x2000] : 0;
                this.bgFetcher.attributes = attributes;
                this.bgFetcher.addr = index << 4;
                if (this.cgbEnabled) {
                    // Preserve the CGB fetcher's latched row, bank and vertical flip.
                    const tileY = (yOffset & 7) ^ ((attributes & 0x40) ? 7 : 0);
                    if (!this.bgTileSelect && index < 128) this.bgFetcher.addr |= 0x1000;
                    this.bgFetcher.addr |= ((attributes & 8) << 10) | (tileY << 1);
                }
                break;
            }

            case 3:
                this.bgFetcher.lowByte = this.lcdReadVram(this.tileRowAddress());
                break;

            case 5:
                this.bgFetcher.highByte = this.lcdReadVram(this.tileRowAddress() + 1);
                // Fall through
            case 6:
            case 7:
                if (this.bgFifo.size === 0) {
                    this.pushTileToFifo();
                } else if (this.bgFetcher.step === 8) {
                    this.bgFetcher.step = 7;
                }
                break;
        }
    }

    // On DMG, each plane samples SCY and LCDC.4 independently. Tile IDs
    // $80–$ff address the same data in both signed and unsigned modes.
    private tileRowAddress() {
        let addr = this.bgFetcher.addr;
        if (this.cgbEnabled) return addr;
        if (!this.bgTileSelect && addr < 0x800) addr |= 0x1000;
        const y = this.fetchWindow ? this.windowCounter : this.scrollY + this.scanline;
        return addr | ((y & 7) << 1);
    }

    /**
     * Push sprite pixels to FIFO
     */
    pushSpriteToFifo() {
        const spriteIndex = this.fetchSprite;
        this.fetchSprite = -1;
        this.oamFetcher.step = 0;

        if (!this.spritesEnabled) return;

        let pos = this.oamFifo.position;

        for (let i = 0; i < 8; i++) {
            const shift = (this.oamFetcher.attributes & 0x20) ? i : (7 - i);
            let bits = ((this.oamFetcher.lowByte >> shift) & 0x01);
            bits |= ((this.oamFetcher.highByte >> shift) & 0x01) << 1;

            if (bits > 0 && (this.oamFifo.content[pos].color === 0 ||
                (this.cgbEnabled && spriteIndex <= this.oamFifo.content[pos].index))) {
                this.oamFifo.content[pos].color = bits;
                this.oamFifo.content[pos].attributes = this.oamFetcher.attributes;
                this.oamFifo.content[pos].index = spriteIndex;
            }
            pos = (pos + 1) & 0x07;
        }
        this.oamFifo.size = 8;
    }

    /**
     * Push tile pixels to FIFO
     */
    pushTileToFifo() {
        for (let i = 0; i < 8; i++) {
            const shift = (this.bgFetcher.attributes & 0x20) ? i : (7 - i);
            let bits = ((this.bgFetcher.lowByte >> shift) & 0x01);
            bits |= ((this.bgFetcher.highByte >> shift) & 0x01) << 1;

            this.bgFifo.content[i].color = bits;
            this.bgFifo.content[i].attributes = this.bgFetcher.attributes;
        }

        this.fetchColumn = (this.fetchColumn + 1) & 0x1F;
        this.bgFifo.position = 0;
        this.bgFifo.size = 8;
        this.bgFetcher.step = 0;
    }

    /**
     * Read VRAM (internal LCD access)
     */
    lcdReadVram(addr: number) {
        return this._gameboy.videoRam[addr & (this._gameboy.videoRamSize - 1)];
    }

    /**
     * Update STAT IRQ
     */
    updateStatIrq() {
        const irqFlag = (
            this.lcdEnabled &&
            ((this.lyCoincidenceFlag && (this.status & StatFlags.CoincidenceIrq)) ||
             (this.irqMode === PpuMode.HBlank && (this.status & StatFlags.HBlankIrq)) ||
             (this.irqMode === PpuMode.OamEvaluation && (this.status & StatFlags.OamIrq)) ||
             (this.irqMode === PpuMode.VBlank && (this.status & StatFlags.VBlankIrq)))
        );

        if (irqFlag && !this.statIrqFlag) {
            this._gameboy.requestInterrupt(0x02); // LCD STAT IRQ
        }
        this.statIrqFlag = Boolean(irqFlag);
    }

    /**
     * Set PPU mode and update irqMode
     */
    setMode(mode: LcdMode) {
        if (this.mode !== mode) {
            this.mode = mode;
            this.irqMode = mode; // irqMode is always current mode
        }
    }

    /**
     * Send frame to display
     */
    sendFrame() {
        this.frameCount++;

        if (this.forceBlankFrame) {
            this._outputBuffers[0].fill(0x7FFF);
            this._outputBuffers[1].fill(0x7FFF);
            this.shadeBuffers?.[0].fill(12);
            this.shadeBuffers?.[1].fill(12);
        }

        this.forceBlankFrame = false;
        this.isFirstFrame = false;

        this._displayBuffer = this._frameBuffer;

        this.completedShades = this.writingShades;

        // Swap buffers
        this._currentBuffer = 1 - this._currentBuffer;
        this._frameBuffer = this._outputBuffers[this._currentBuffer];
        this.writingShades = this.shadeBuffers?.[this._currentBuffer] ?? null;
    }

    /**
     * Update DMG palette colors for display
     */
    updateDmgPalette() {
        // Default DMG green shades (RGB555)
        const dmgColors = [
            0x7FFF, // White (lightest)
            0x56B5, // Light gray
            0x294A, // Dark gray
            0x0000  // Black (darkest)
        ];

        for (let i = 0; i < 4; i++) {
            this.cgbBgPalettes[i] = dmgColors[i];
            this.cgbObjPalettes[i] = dmgColors[i];
            this.cgbObjPalettes[i + 4] = dmgColors[i];
        }
    }

    // ============================================
    // Register Read/Write
    // ============================================

    /**
     * Read PPU register
     */
    read(addr: number) {
        switch (addr) {
            case 0xFF40: return this.control;
            case 0xFF41:
                return 0x80 |
                       (this.status & 0x78) |
                       (this.lyCoincidenceFlag ? 0x04 : 0x00) |
                       this.mode;
            case 0xFF42: return this.scrollY;
            case 0xFF43: return this.scrollX;
            case 0xFF44: return this.ly;
            case 0xFF45: return this.lyCompare;
            case 0xFF47: return this.bgPalette;
            case 0xFF48: return this.objPalette0;
            case 0xFF49: return this.objPalette1;
            case 0xFF4A: return this.windowY;
            case 0xFF4B: return this.windowX;
            default: return 0xFF;
        }
    }

    // Early DMG write signals, one dot before the register settles. These
    // edges are visible in the Mealybug DMG-blob LCDC and palette captures.
    beginDmgWrite(addr: number, value: number) {
        if (addr !== 0xff40) {
            // The palette bus briefly carries old | new. A stalled FIFO
            // emits no pixel during this dot.
            this.write(addr, this.read(addr) | value);
            return;
        }

        this.largeSprites = (value & 4) !== 0;
        if (!(value & 0x20)) this.windowEnabled = false;
        // The first visible pixel samples the layer enables early. Dropping
        // OBJ enable during a fetch also releases the stalled background.
        if (this.drawnPixels === 0) this.bgEnabled = (value & 1) !== 0;
        if (this.drawnPixels === 0 || this.fetchSprite >= 0) {
            this.spritesEnabled = (value & 2) !== 0;
            if (!this.spritesEnabled) this.fetchSprite = -1;
        }
    }

    /**
     * Write PPU register
     */
    write(addr: number, value: number) {
        switch (addr) {
            case 0xFF40:
                this.control = value;
                this.updateLcdControl(value);
                break;

            case 0xFF41:
                if (!this.cgbEnabled) {
                    // STAT write bug (DMG only): enable all IRQ sources for one cycle
                    this.status = 0xF8 | (this.status & 0x07);
                    this.updateStatIrq();
                }

                this.status = value & 0xF8;
                this.updateStatIrq();
                break;

            case 0xFF42: this.scrollY = value; break;
            case 0xFF43: this.scrollX = value; break;

            case 0xFF45:
                this.lyCompare = value;
                if (this.lcdEnabled) {
                    this.idleCycles = 0;
                    this.lyCoincidenceFlag = this.lyCompare === this.lyForCompare;
                    this.updateStatIrq();
                }
                break;

            case 0xFF47: this.bgPalette = value; break;
            case 0xFF48: this.objPalette0 = value; break;
            case 0xFF49: this.objPalette1 = value; break;
            case 0xFF4A: this.windowY = value; break;
            case 0xFF4B: this.windowX = value; break;
        }
    }

    /**
     * Update LCD control register (LCDC)
     */
    updateLcdControl(value: number) {
        const wasEnabled = this.lcdEnabled;
        this.lcdEnabled = (value & 0x80) !== 0;

        if (wasEnabled && !this.lcdEnabled) {
            // LCD turned off
            if (this.mode !== PpuMode.VBlank) {
                this.sendFrame();
            }

            this.cycle = 0;
            this.scanline = 0;
            this.ly = 0;
            this.lyForCompare = 0;

            this.oamReadBlocked = false;
            this.oamWriteBlocked = false;
            this.vramReadBlocked = false;
            this.vramWriteBlocked = false;

            this.irqMode = PpuMode.NoIrq;
            this.wyEnableFlag = false;
            this.spriteCount = 0;
            this.spritesAtX.fill(0);
            this.lcdDisabled = true;

            this.setMode(PpuMode.HBlank);
        } else if (!wasEnabled && this.lcdEnabled) {
            // LCD turned on
            this.lcdDisabled = false;
            this.isFirstFrame = true;
            this.forceBlankFrame = !this.cgbEnabled;
            this.cycle = 7; // Start at cycle 7 per Mesen reference
            this.idleCycles = 0;
            this.irqMode = PpuMode.NoIrq;
            this.resetRenderer();
            this.lyCoincidenceFlag = this.lyCompare === this.lyForCompare;
            this.updateStatIrq();
        }

        this.windowTilemapSelect = (value & 0x40) !== 0;
        this.windowEnabled = (value & 0x20) !== 0;
        this.bgTileSelect = (value & 0x10) !== 0;
        this.bgTilemapSelect = (value & 0x08) !== 0;
        this.largeSprites = (value & 0x04) !== 0;
        this.spritesEnabled = (value & 0x02) !== 0;
        this.bgEnabled = (value & 0x01) !== 0;

        this.wyEnableFlag = this.wyEnableFlag || (this.scanline === this.windowY && this.windowEnabled);
    }

    // ============================================
    // CGB Register Access
    // ============================================

    /**
     * Read CGB-specific register
     */
    readCgbRegister(addr: number) {
        if (!this.cgbEnabled) return 0xFF;

        switch (addr) {
            case 0xFF4F: return this.cgbVramBank | 0xFE;
            case 0xFF68: return this.cgbBgPalPosition | (this.cgbBgPalAutoInc ? 0x80 : 0) | 0x40;
            case 0xFF69: return this.readCgbPalette(this.cgbBgPalPosition, this.cgbBgPalettes);
            case 0xFF6A: return this.cgbObjPalPosition | (this.cgbObjPalAutoInc ? 0x80 : 0) | 0x40;
            case 0xFF6B: return this.readCgbPalette(this.cgbObjPalPosition, this.cgbObjPalettes);
            default: return 0xFF;
        }
    }

    /**
     * Write CGB-specific register
     */
    writeCgbRegister(addr: number, value: number) {
        if (!this.cgbEnabled) return;

        switch (addr) {
            case 0xFF4C:
                this.cgbEnabled = (value & 0x0C) === 0;
                break;

            case 0xFF4F:
                this.cgbVramBank = value & 0x01;
                break;

            case 0xFF68:
                this.cgbBgPalPosition = value & 0x3F;
                this.cgbBgPalAutoInc = (value & 0x80) !== 0;
                break;

            case 0xFF69:
                this.writeCgbPalette(
                    this.cgbBgPalPosition,
                    this.cgbBgPalettes,
                    this.cgbBgPalAutoInc,
                    value
                );
                if (this.cgbBgPalAutoInc) {
                    this.cgbBgPalPosition = (this.cgbBgPalPosition + 1) & 0x3F;
                }
                break;

            case 0xFF6A:
                this.cgbObjPalPosition = value & 0x3F;
                this.cgbObjPalAutoInc = (value & 0x80) !== 0;
                break;

            case 0xFF6B:
                this.writeCgbPalette(
                    this.cgbObjPalPosition,
                    this.cgbObjPalettes,
                    this.cgbObjPalAutoInc,
                    value
                );
                if (this.cgbObjPalAutoInc) {
                    this.cgbObjPalPosition = (this.cgbObjPalPosition + 1) & 0x3F;
                }
                break;
        }
    }

    /**
     * Read CGB palette data
     */
    readCgbPalette(position: number, palette: Uint16Array) {
        if (this.mode <= PpuMode.OamEvaluation) {
            const colorIndex = position >> 1;
            if (position & 0x01) {
                return (palette[colorIndex] >> 8) & 0xFF;
            } else {
                return palette[colorIndex] & 0xFF;
            }
        }
        return 0xFF;
    }

    /**
     * Write CGB palette data
     */
    writeCgbPalette(position: number, palette: Uint16Array, autoInc: boolean, value: number) {
        if (this.mode <= PpuMode.OamEvaluation) {
            const colorIndex = position >> 1;
            if (position & 0x01) {
                palette[colorIndex] = (palette[colorIndex] & 0x00FF) | (value << 8);
            } else {
                palette[colorIndex] = (palette[colorIndex] & 0xFF00) | value;
            }
        }
    }

    // ============================================
    // VRAM/OAM Access
    // ============================================

    /**
     * Check if VRAM read is allowed
     */
    isVramReadAllowed() {
        return !this.vramReadBlocked;
    }

    /**
     * Check if VRAM write is allowed
     */
    isVramWriteAllowed() {
        return !this.vramWriteBlocked;
    }

    /**
     * Check if OAM read is allowed
     */
    isOamReadAllowed() {
        return !this.oamReadBlocked;
    }

    /**
     * Check if OAM write is allowed
     */
    isOamWriteAllowed() {
        return !this.oamWriteBlocked;
    }

    // ============================================
    // State Serialization
    // ============================================

    syncState(s: State) {
        this.mode = s.int(this.mode, 3) as LcdMode;
        this.irqMode = s.int(this.irqMode, 4) as IrqMode;
        this.scanline = s.int(this.scanline, 153);
        this.cycle = s.int(this.cycle, 456);
        this.ly = s.int(this.ly);
        this.lyCompare = s.int(this.lyCompare);
        this.lyForCompare = s.int(this.lyForCompare, 255, -1);
        this.lyCoincidenceFlag = s.flag(this.lyCoincidenceFlag);
        this.control = s.int(this.control);
        this.status = s.int(this.status);
        this.scrollX = s.int(this.scrollX);
        this.scrollY = s.int(this.scrollY);
        this.windowX = s.int(this.windowX);
        this.windowY = s.int(this.windowY);
        this.lcdEnabled = s.flag(this.lcdEnabled);
        this.windowTilemapSelect = s.flag(this.windowTilemapSelect);
        this.windowEnabled = s.flag(this.windowEnabled);
        this.bgTileSelect = s.flag(this.bgTileSelect);
        this.bgTilemapSelect = s.flag(this.bgTilemapSelect);
        this.largeSprites = s.flag(this.largeSprites);
        this.spritesEnabled = s.flag(this.spritesEnabled);
        this.bgEnabled = s.flag(this.bgEnabled);
        this.bgPalette = s.int(this.bgPalette);
        this.objPalette0 = s.int(this.objPalette0);
        this.objPalette1 = s.int(this.objPalette1);
        s.block(this.cgbBgPalettes);
        s.block(this.cgbObjPalettes);
        this.cgbBgPalPosition = s.int(this.cgbBgPalPosition, 63);
        this.cgbBgPalAutoInc = s.flag(this.cgbBgPalAutoInc);
        this.cgbObjPalPosition = s.int(this.cgbObjPalPosition, 63);
        this.cgbObjPalAutoInc = s.flag(this.cgbObjPalAutoInc);
        this.cgbVramBank = s.int(this.cgbVramBank, 1);
        this.cgbEnabled = s.flag(this.cgbEnabled);
        this.statIrqFlag = s.flag(this.statIrqFlag);
        this.frameCount = s.int(this.frameCount, Number.MAX_SAFE_INTEGER);
        this.idleCycles = s.int(this.idleCycles, 456, -1);
        this.drawnPixels = s.int(this.drawnPixels, 160, -15);
        this.fetchColumn = s.int(this.fetchColumn);
        this.fetchWindow = s.flag(this.fetchWindow);
        this.windowCounter = s.int(this.windowCounter, 255, -1);
        this.wyEnableFlag = s.flag(this.wyEnableFlag);
        this.pendingWindowStart = s.flag(this.pendingWindowStart);
        this.fetchSprite = s.int(this.fetchSprite, 9, -1);
        this.spriteCount = s.int(this.spriteCount, 10);
        s.block(this.spritesAtX);
        s.block(this.spriteY);
        s.block(this.spriteIndexes);
        this.oamReadBlocked = s.flag(this.oamReadBlocked);
        this.oamWriteBlocked = s.flag(this.oamWriteBlocked);
        this.vramReadBlocked = s.flag(this.vramReadBlocked);
        this.vramWriteBlocked = s.flag(this.vramWriteBlocked);
        this.lcdDisabled = s.flag(this.lcdDisabled);
        this.isFirstFrame = s.flag(this.isFirstFrame);
        this.forceBlankFrame = s.flag(this.forceBlankFrame);
        this.rendererIdle = s.flag(this.rendererIdle);

        for (const fifo of [this.bgFifo, this.oamFifo]) {
            fifo.position = s.int(fifo.position, 7);
            fifo.size = s.int(fifo.size, 8);
            for (const pixel of fifo.content) {
                pixel.color = s.int(pixel.color, 3);
                pixel.attributes = s.int(pixel.attributes);
                pixel.index = s.int(pixel.index);
            }
        }
        for (const fetch of [this.bgFetcher, this.oamFetcher]) {
            fetch.addr = s.int(fetch.addr, 0xffff);
            fetch.attributes = s.int(fetch.attributes);
            fetch.step = s.int(fetch.step, 8);
            fetch.lowByte = s.int(fetch.lowByte);
            fetch.highByte = s.int(fetch.highByte);
        }

        // At LCD startup the displayed frame can also be the drawing target.
        // Store both indices so even a partially drawn scanline survives.
        this._currentBuffer = s.int(this._currentBuffer, 1);
        const shown = s.int(this._outputBuffers.indexOf(this._displayBuffer), 1);
        for (const buffer of this._outputBuffers) s.block(buffer);
        if (this.shadeBuffers) for (const buffer of this.shadeBuffers) s.block(buffer);
        if (s.loading) {
            this._frameBuffer = this._outputBuffers[this._currentBuffer];
            this._displayBuffer = this._outputBuffers[shown];
            this.writingShades = this.shadeBuffers?.[this._currentBuffer] ?? null;
            this.completedShades = this.shadeBuffers?.[shown] ?? null;
        }
    }

    /**
     * Serialize PPU state
     */
    serialize() {
        return {
            scanline: this.scanline,
            cycle: this.cycle,
            mode: this.mode,
            ly: this.ly,
            lyCompare: this.lyCompare,
            lyForCompare: this.lyForCompare,
            lyCoincidenceFlag: this.lyCoincidenceFlag,
            control: this.control,
            status: this.status,
            scrollX: this.scrollX,
            scrollY: this.scrollY,
            windowX: this.windowX,
            windowY: this.windowY,
            bgPalette: this.bgPalette,
            objPalette0: this.objPalette0,
            objPalette1: this.objPalette1,
            frameCount: this.frameCount,
            cgbBgPalettes: Array.from(this.cgbBgPalettes),
            cgbObjPalettes: Array.from(this.cgbObjPalettes),
            cgbBgPalPosition: this.cgbBgPalPosition,
            cgbObjPalPosition: this.cgbObjPalPosition,
            cgbVramBank: this.cgbVramBank
        };
    }

    /**
     * Deserialize PPU state
     */
    deserialize(state: ReturnType<GbPpu['serialize']>) {
        this.scanline = state.scanline;
        this.cycle = state.cycle;
        this.mode = state.mode;
        this.ly = state.ly;
        this.lyCompare = state.lyCompare;
        this.lyForCompare = state.lyForCompare;
        this.lyCoincidenceFlag = state.lyCoincidenceFlag;
        this.control = state.control;
        this.status = state.status;
        this.scrollX = state.scrollX;
        this.scrollY = state.scrollY;
        this.windowX = state.windowX;
        this.windowY = state.windowY;
        this.bgPalette = state.bgPalette;
        this.objPalette0 = state.objPalette0;
        this.objPalette1 = state.objPalette1;
        this.frameCount = state.frameCount;

        if (state.cgbBgPalettes) {
            this.cgbBgPalettes.set(state.cgbBgPalettes);
        }
        if (state.cgbObjPalettes) {
            this.cgbObjPalettes.set(state.cgbObjPalettes);
        }
        this.cgbBgPalPosition = state.cgbBgPalPosition;
        this.cgbObjPalPosition = state.cgbObjPalPosition;
        this.cgbVramBank = state.cgbVramBank;

        this.updateLcdControl(this.control);
    }
}

// Export
export {
    GbPpu,
    PpuMode,
    StatFlags,
    SCREEN_WIDTH,
    SCREEN_HEIGHT,
    SCANLINE_COUNT,
    CYCLES_PER_SCANLINE
};
