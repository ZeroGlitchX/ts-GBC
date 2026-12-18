# Technical Overview

Architecture of the ts-GBC emulator.

## System Architecture

```
┌─────────────────────────────────────────────────────┐
│      Page controls and files  ·  src/main.ts        │
└────────────────────────┬────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────┐
│              BrowserHost  ·  src/browser.ts         │
│   Input   │  Pacing   │  Canvas  │  Audio  │  Saves │
└────────────────────────┬────────────────────────────┘
                         │
┌────────────────────────▼────────────────────────────┐
│               Gameboy  ·  src/gameboy.ts            │
│  Bus and interrupts  │  Cartridge  │  Device clocks │
└────┬───────────┬──────────────┬──────────────┬──────┘
     │           │              │              │
┌────▼───┐ ┌────▼────┐ ┌──────▼────┐ ┌──────▼────┐
│  CPU   │ │   PPU   │ │    APU    │ │   Timer   │
│(LR35902)│ │(Graphics)│ │  (Audio)  │ │  + DMA  │
└────┬───┘ └────┬────┘ └──────┬────┘ └──────┬────┘
     │          │             │             │
     └──────────┴─────┬───────┴─────────────┘
                      │
          ┌───────────▼───────────┐
          │   16-bit Address Bus  │
          └───────────┬───────────┘
                      │
        ┌─────────────┼─────────────┐
        │             │             │
    ┌───▼──┐  ┌──────▼────┐  ┌────▼──────┐
    │ ROM  │  │VRAM/WRAM  │  │ Cart RAM  │
    │Banks │  │ I/O/HRAM  │  │ (Battery) │
    └──────┘  └───────────┘  └───────────┘
        │
    ┌───▼─────────────────────────────┐
    │     Cartridge Mapper Layer      │
    │  (MBC1/2/3/5/MMM01/WisdomTree)  │
    └─────────────────────────────────┘
```

## Core Components

### Machine (`src/gameboy.ts`)

`new Gameboy()` creates the CPU, PPU, APU, timer and DMA controller. The coordinator implements the CPU bus, routes memory and register accesses, advances devices and records interrupts. Banking registers reset on power-up. Each mapper handles its own bank selection and writes.

- `loadRom(bytes)` accepts an `ArrayBuffer` or `Uint8Array`. Check its boolean result and `lastLoadError`. Cartridge validation happens before flushing the previous battery. The incoming save loads after the flush, including when reloading the same game.
- `setButtons(mask)` replaces all eight pressed bits together. Zero releases all buttons.
- `runFrame()` advances by one frame budget and returns the PPU's most recent RGB555 buffer, including when the LCD is disabled. The buffers alternate and are reused. Copy the array before retaining a frame.
- `powerOn()` resets the machine with the same cartridge. `getState()` is a partial debug snapshot.

The browser sets `hardware: 'cgb'` to run a physical Color model for every cartridge. The default `'auto'` lets the headless test suite select a DMG for original games. `model` identifies the physical machine. `isCgb()` reports whether the cartridge uses native CGB features. A compatibility cartridge retains the Color CPU startup signature, RAM capacity, sound hardware and DMA bus behavior. It cannot select extra banks, enable double speed or program Color palettes. Header byte `$0143` selects native mode when bit 7 is set. Bit 6 differentiates Color-only titles from dual-compatible titles. See [Nintendo's programming manual, chapter 1](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=10).

The constructor also accepts three optional services. `audio` receives stereo sample pairs through the [audio sink](#audio-output). `battery` provides `load` and `save` for cartridge RAM and clock data. `now` supplies milliseconds since the epoch to the MBC3 clock and defaults to `Date.now`. The hardware runner supplies emulated elapsed time for RTC tests without changing the process clock.

### Browser host (`src/browser.ts`)

`new BrowserHost(canvas)` owns a single machine, the browser audio device, controller polling, keyboard state, frame scheduling and presentation. The page uses `host.loadRom(bytes)` to start playback after successful validation. A rejected load preserves the current playback and pause state. The host cancels the pending frame and clears queued audio on pause, stop and reset. The page owns file selection, drag-and-drop, volume, controller preferences and the optional debug overlay.

[Display](../src/display.ts) paints the 160 × 144 canvas. The [standby WebP](../assets/standby.webp) supplies the automatic color preview. [Shade mapping](../src/standby.ts) assigns each lighthouse color its original palette index using RGB555 and computes a background shade by brightness for other colors. The preview decodes on a separate surface, so a late image load cannot paint over a cartridge frame. The file picker prompt sits over the canvas and disappears on a successful load. CSS scales the upright handheld to fit short screens and keeps its controls below the canvas in both orientations. Native color conversion uses a shared 128 KiB table indexed by RGB555 and a reusable 32-bit view over the canvas image. The table is initialized in RGBA byte order. Headless checks compare the PPU's completed buffer directly. The browser adapter tests check all 32,768 colors separately.

### Save states

Call `gameboy.saveState()` between instructions for an independent `Uint8Array`. Pass it to `gameboy.loadState(bytes)` with the same cartridge, model and boot configuration. The [binary format](../src/saveState.ts) uses a version, FNV-1a checksum, cartridge ID and fixed-order data from each device’s `syncState`. Bump the version when changing the layout. The ID includes the program hash, memory sizes and mapper configuration. The snapshot excludes ROM contents and browser resources.

The machine validates the entire stream before flushing any dirty battery data and applying the snapshot. Restored RAM and MBC3 registers start clean. The live clock resumes at the saved fraction of a second and keeps its separate latched view. Both render buffers, compatibility shades, FIFO entries, fetchers, DMA progress, serial edges and sound channels are captured. The audio sink discards queued output. Physical inputs, volume, theme and palette preferences stay with the host.

`await host.saveState(slot)` and `await host.loadState(slot)` use slots 1–9 in the `states` object store of the `ts-gbc` IndexedDB database. Slot 0 is the default in-memory quick checkpoint. The host waits for transaction completion and discards pending reads on reset, stop, cartridge replacement or a newer load. A successful restore presents the saved frame immediately and retains the current pause state.

### Original cartridges on Color hardware

[The startup shortcut](../src/bootRoms.ts) mirrors the [CGB compatibility lookup](https://github.com/gbdev/pandocs/blob/master/src/Power_Up_Sequence.md#compatibility-palettes). It checks both licensee formats, sums all 16 raw title bytes modulo 256 and checks the fourth character for ambiguous entries. The original table offsets in the bundled CGB boot data select three four-color RGB555 palettes. The high bit of the selected entry requests the original tile map. The twelve directional overrides read the same color data.

The PPU applies BGP, OBP0 and OBP1 during rendering. In compatibility mode it also saves a byte per pixel identifying the palette and final shade, including any register changes during a scanline. Values 0–3 identify the background or window, 4–7 and 8–11 select the two sprite palettes, and 12 represents a blanked white pixel. This costs 45 KiB for the two buffers, allocated only in compatibility mode. The display can recolor an already presented frame with a 13-entry lookup table without rerunning the CPU. Automatic mode and native Color games use the original RGB555 output directly.

The browser stores a mode and preset index under `gbc_display_<hash>`. The FNV-1a hash covers the bank-aligned program bytes after GBX parsing. The original battery and clock keys are unchanged. The separate page theme uses `gb_theme`.

### CPU (`src/cpu.ts`)

Sharp LR35902 processor emulation (Z80-like, 8-bit):

**Registers:**
- 8-bit: A (accumulator), B, C, D, E, H, L, F (flags)
- 16-bit pairs: AF, BC, DE, HL, SP, PC
- Special: IME (interrupt master enable)

**Flags Register (F):**
| Bit | Flag | Description |
|-----|------|-------------|
| 7 | Z | Zero (result is zero) |
| 6 | N | Subtract (last op was subtraction) |
| 5 | H | Half-carry (bit 3 → bit 4 carry) |
| 4 | C | Carry (bit 7 overflow) |

**Instruction Categories:**
- Load: `LD r,n` | `LD r,r` | `LD r,(HL)` | `LDI/LDD` | `LDH`
- Arithmetic: `ADD/ADC/SUB/SBC/AND/OR/XOR/CP`
- Bit operations: `BIT/RES/SET` (test, reset, set)
- Shifts: `RLC/RRC/RL/RR/SLA/SRA/SRL/SWAP`
- Jumps: `JP/JR/CALL/RET/RST` (conditional variants)
- Stack: `PUSH/POP` (16-bit)
- Control: `HALT/STOP/EI/DI/NOP`

**Interrupts:**
| Priority | Source | Vector | IF Bit |
|----------|--------|--------|--------|
| 1 | VBlank | 0x40 | 0x01 |
| 2 | LCD STAT | 0x48 | 0x02 |
| 3 | Timer | 0x50 | 0x04 |
| 4 | Serial | 0x58 | 0x08 |
| 5 | Joypad | 0x60 | 0x10 |

### PPU (`src/ppu.ts`)

The PPU owns the 160 × 144 display dimensions and scanline timing used by the renderer and system coordinator. [Nintendo Game Boy Programming Manual, LCD screen diagram](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=53)

**Scanline Timing (456 cycles per line, 154 lines per frame):**
| Mode | Cycles | Description |
|------|--------|-------------|
| 2 (OAM) | 80 | Sprite evaluation |
| 3 (Draw) | Variable with fetch stalls | Pixel rendering |
| 0 (HBlank) | Remainder of the visible line | Horizontal blank |
| 1 (VBlank) | 4560 | Vertical blank (lines 144-153) |

**Rendering Pipeline:**
1. **Fetcher:** State machine fetches tile data from VRAM
2. **Pixel FIFO:** 8-entry queue mixes background and sprite pixels
3. **Output:** RGB555 values written to frame buffer

**DMG rendering during a scanline**

Nintendo describes the LCD registers and display restrictions in the [Game Boy Programming Manual, chapter 2](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=53). The timing below follows [Mealybug’s hardware observations](https://github.com/mattcurrie/mealybug-tearoom-tests/blob/70e88fb90b59d19dfbb9c3ac36c64105202bb1f4/the-comprehensive-game-boy-ppu-documentation.md) and the DMG-blob reference screens. CGB revisions can differ.

- Each CPU write still takes four T-cycles. The DMG palette bus carries the previous and incoming values combined with bitwise OR for one dot before settling. A fetch stall can consume that dot without emitting a pixel. Direct initialization writes consume no CPU time.
- A tile fetch latches its map index. Each plane then samples SCY and LCDC bit 4 again. The sprite fetcher likewise checks LCDC bit 2 for each plane. A change between reads can mix data from two rows or tiles.
- A window trigger resets the background FIFO. Clearing the window enable bit returns the fetcher to the background on a tile boundary. A later WX match can start another window row on the same scanline.
- Mode 2 keeps the first ten vertically matching sprites, including those offscreen. A bit mask per X coordinate preserves OAM order for ties. Inside a bus access, the PPU batches OAM reads up to the next access change and skips redundant mode checks only when the FIFO cannot reach HBlank. The offline tests compare those paths with single-dot execution.

**LCDC Register (0xFF40):**
| Bit | Function |
|-----|----------|
| 7 | LCD enable |
| 6 | Window tilemap (0=0x9800, 1=0x9C00) |
| 5 | Window enable |
| 4 | BG tile data (0=0x8800, 1=0x8000) |
| 3 | BG tilemap (0=0x9800, 1=0x9C00) |
| 2 | Sprite size (0=8x8, 1=8x16) |
| 1 | Sprites enable |
| 0 | DMG background and window enable, CGB background priority |

**Color Handling:**
- DMG: 2-bit palette indices via BGP/OBP0/OBP1
- CGB: 15-bit RGB (5-5-5) from 32-color palette RAM

### APU (`src/apu.ts`)

Audio Processing Unit with 4 channels:

| Channel | Type | Features |
|---------|------|----------|
| 1 | Square | Frequency sweep, envelope |
| 2 | Square | Envelope only |
| 3 | Wave | Custom 16-byte waveform |
| 4 | Noise | LFSR, envelope |

The frame sequencer advances at 512 Hz on falling edges of DIV bit 4, or DIV bit 5 in double speed. A DIV reset can produce the same edge. Starting the APU while the input is high skips the first falling edge. Channel timers and sample production share the LCD dot clock across CPU speed changes.

- Steps 0,2,4,6: Length counter
- Steps 2,6: Sweep (channel 1)
- Step 7: Envelope

**Audio Registers (0xFF10-0xFF26):**
- NR10-NR14: Channel 1 (sweep, duty, envelope, frequency)
- NR21-NR24: Channel 2 (duty, envelope, frequency)
- NR30-NR34: Channel 3 (wave enable, length, volume, frequency)
- NR41-NR44: Channel 4 (length, envelope, polynomial counter)
- NR50 (`FF24`) applies left volume from bits 4–6 and right volume from bits 0–2. The gain is `(level + 1) / 8` on each side. The VIN bits are stored but have no input source.
- NR51 (`FF25`) routes channels 1–4 to the left with bits 4–7 and to the right with bits 0–3. Unrouting all channels silences that terminal.
- NR52 (`FF26`) controls power. Its low four bits report active channels. Power-off preserves wave RAM. DMG also retains length counters and allows length writes while off.

CGB reads of PCM12 (`FF76`) and PCM34 (`FF77`) expose the four digital outputs before panning. Each pair packs the lower-numbered channel in the low nibble. The mixer maps 4-bit samples to the inverted DAC range, sums the routed channels and applies a separate high-pass filter per speaker. The filters use model-specific coefficients adjusted for the playback rate. [Nintendo manual, sound control registers §2.5](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=80) · [Pan Docs, APU details](https://github.com/gbdev/pandocs/blob/master/src/Audio_details.md) · [Wave RAM and trigger behavior](https://gbdev.gg8.se/wiki/articles/Gameboy_sound_hardware)

**Output Path:**
```
Channels → Stereo mixer → AudioSink → AudioWorklet or ScriptProcessor → Player gain → Speakers
```

### Divider, timer and serial port (`src/timer.ts`)

**Registers:**
| Address | Name | Description |
|---------|------|-------------|
| 0xFF01 | SB | Serial shift register |
| 0xFF02 | SC | Start, CGB fast clock and internal clock selection |
| 0xFF04 | DIV | Divider (increments every 256 cycles) |
| 0xFF05 | TIMA | Timer counter |
| 0xFF06 | TMA | Timer modulo (reload value) |
| 0xFF07 | TAC | Timer control (enable + clock select) |

**TAC Clock Select:**
| Bits 1-0 | Frequency | Cycles |
|----------|-----------|--------|
| 00 | 4096 Hz | 1024 |
| 01 | 262144 Hz | 16 |
| 10 | 65536 Hz | 64 |
| 11 | 16384 Hz | 256 |

TIMA reloads from TMA and requests its interrupt four CPU T-cycles after overflow. A TIMA write during that delay cancels the reload. During the reload cycle, TIMA follows TMA. The timer advances directly to divider edges and reload events. TAC transitions use the falling-edge rule validated by the DMG acceptance suite. Individual CGB timer-enable quirks still need hardware-specific coverage. [Pan Docs timer behavior](https://github.com/gbdev/pandocs/blob/master/src/Timer_Obscure_Behaviour.md) · [Mooneye timer tests](https://github.com/Gekkio/mooneye-test-suite/tree/443f6e1/acceptance/timer)

The serial port uses the same divider as TIMA. Falling edges of bit 7 toggle the serial clock, or bit 2 when CGB SC bit 1 selects fast mode. Each bit takes two edges. From a cleared divider, a byte takes 4,096 CPU T-cycles normally or 128 in fast mode. At double speed those take 2,048 or 64 LCD dots respectively. The first edge depends on divider phase, including any DIV reset during a transfer. The disconnected input shifts in ones. The eighth shift clears SC bit 7 and requests IF bit 3. On Color hardware, acknowledging a pending serial interrupt also clears a completion during the four CPU clocks of the vector fetch. The byte still shifts in. This boundary is covered by the Gambatte serial interrupt tests at both speeds. External clock mode waits indefinitely without a peer. [Nintendo manual, serial port](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=28) · [Mooneye serial alignment](https://github.com/Gekkio/mooneye-test-suite/blob/443f6e1/acceptance/serial/boot_sclk_align-dmgABCmgb.s)

### DMA Controller (`src/dmaController.ts`)

OAM DMA copies 160 bytes to sprite RAM. On a fresh FF46 write the CPU can still access OAM for the following machine cycle, subject to LCD access rules. A restart keeps the old transfer active until the new source takes over. [Mooneye startup test](https://github.com/Gekkio/mooneye-test-suite/blob/443f6e1/acceptance/oam_dma_start.s)

CGB general DMA pauses the CPU for a burst. HBlank DMA pauses it for one 16-byte block per visible HBlank. The copy advances the timer, PPU and other peripherals every two LCD dots per byte. A block’s 32 data-transfer dots span 32 normal-speed CPU T-cycles or 64 double-speed T-cycles. The implementation budgets one additional CPU machine cycle per burst for entry and exit. Cancelling HBlank DMA preserves its remaining block count in FF55. [Nintendo Game Boy Programming Manual, DMA transfers](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=62) · [Pan Docs VRAM DMA](https://github.com/gbdev/pandocs/blob/master/src/VDMA.md) · [SameBoy transfer implementation](https://github.com/LIJI32/SameBoy/blob/master/Core/memory.c)

## Memory Map

```
0x0000-0x00FF  Boot ROM (disabled via 0xFF50)
0x0000-0x3FFF  ROM Bank 0 (16KB, fixed)
0x4000-0x7FFF  ROM Bank 1-N (16KB, switchable)
0x8000-0x9FFF  Video RAM (8KB DMG, 16KB CGB)
0xA000-0xBFFF  Cartridge RAM (8KB, battery-backed)
0xC000-0xCFFF  Work RAM Bank 0 (4KB)
0xD000-0xDFFF  Work RAM Bank 1-7 (4KB, CGB switchable)
0xE000-0xFDFF  Echo RAM (mirror of 0xC000-0xDDFF)
0xFE00-0xFE9F  OAM (40 sprites × 4 bytes)
0xFEA0-0xFEFF  Unusable
0xFF00-0xFF7F  I/O Registers
0xFF80-0xFFFE  High RAM (127 bytes)
0xFFFF         Interrupt Enable (IE)
```

## Cartridge Mappers

### Mapper Factory (`src/mappers/mapperFactory.ts`)

Selects mapper by cartridge type byte (0x0147) or GBX footer:

| Cart Type | Mapper |
|-----------|--------|
| 0x00, 0x08, 0x09 | ROM (no banking) |
| 0x01-0x03 | MBC1 |
| 0x05-0x06 | MBC2 |
| 0x0B-0x0D | MMM01 |
| 0x0F-0x13 | MBC3 |
| 0x19-0x1E | MBC5 |
| Default | Generic |

### MBC1 (`src/mappers/mbc1Mapper.ts`)

Most common Game Boy mapper:

| Address | Write Function |
|---------|----------------|
| 0x0000-0x1FFF | RAM enable (0x0A enables) |
| 0x2000-0x3FFF | ROM bank select (bits 0-4) |
| 0x4000-0x5FFF | RAM bank / ROM upper bits |
| 0x6000-0x7FFF | Banking mode (0=ROM, 1=RAM) |

Special: MBC1M detection for multi-cart ROMs (4-bit shift mode).

### MBC3 (`src/mappers/mbc3Mapper.ts`)

After enabling RAM and the RTC with `0x0A`, writes to `0x4000–0x5FFF` select RAM banks 0–3 or a clock register. Only timer cartridges (types `0x0F`, `0x10` or equivalent GBX metadata) expose the clock. Disabled and unmapped reads return `0xFF` and writes do nothing. The selected register occupies the entire `0xA000–0xBFFF` window.

- 0x08: Seconds
- 0x09: Minutes
- 0x0A: Hours
- 0x0B: Day (lower 8 bits)
- 0x0C: Day (upper bit), carry, halt

Writing 0 then 1 to `0x6000–0x7FFF` snapshots the counters. Reads use that snapshot until another latch or a console reset. Writes update the running clock. Bit 6 of register `0x0C` halts the counters, and bit 7 stays set after the 512-day rollover until software clears it. The clock calculates elapsed wall time on access, so pausing or closing the page still advances a running clock. Writing seconds clears fractional time. [Nintendo manual, MBC3](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=216) · [RTC3Test](https://github.com/aaaaaa123456789/rtc3test)

### MBC5 (`src/mappers/mbc5Mapper.ts`)

Extended banking for larger ROMs:
- 9-bit ROM bank number (512 banks max)
- Rumble bit in RAM bank register (not implemented)

## GBX Footer (`src/gbxFooter.ts`)

Extended ROM format with metadata in last 64 bytes:

```
Offset 0x00: Mapper ID (4 ASCII chars)
Offset 0x04: Battery flag
Offset 0x05: Rumble flag
Offset 0x06: RTC flag
Offset 0x08: ROM size (32-bit BE)
Offset 0x0C: RAM size (32-bit BE)
Offset 0x10: Mapper variables (8 × 32-bit)
Offset 0x30: Footer size (32-bit BE)
Offset 0x34: Major version
Offset 0x38: Minor version
Offset 0x3C: Signature "GBX!"
```

## Boot ROM (`src/bootRoms.ts`)

Embedded startup programs for optional boot execution
- **DMG:** 256 bytes (logo scroll, checksum)
- **SGB/SGB2:** 256 bytes each
- **CGB:** 2,304-byte address image with a shortened startup sequence, mode detection and palette tables

Boot bypass starts the LCD in VBlank and initializes the hidden divider phase before the first opcode fetch. The DMG preset uses `0xABC8` and the tail of line 153 with LY already zero. DMG bypass clears VRAM, expands the cartridge header into tiles 1–24, and restores tile 25 and the tile map from the bootstrap sequence. Games can reuse these tiles or leave them visible until they draw their first screen. Both Color presets start on line 144 with VRAM bank 0. Native Color uses divider `0x1EA0` and compatibility mode uses `0x267C`. [Divider measurements](https://raw.githubusercontent.com/geaz/emu-gameboy/master/docs/The%20Cycle-Accurate%20Game%20Boy%20Docs.pdf#page=19) These are reproducible starting points. Exact CGB boot duration can vary with cartridge data. Enabling the boot ROM lets it drive the LCD and divider instead. [Mooneye DMG divider](https://github.com/Gekkio/mooneye-test-suite/blob/443f6e1/acceptance/boot_div-dmgABCmgb.s) · [Pan Docs power-up sequence](https://github.com/gbdev/pandocs/blob/master/src/Power_Up_Sequence.md)

## Input Handling

The host combines held keyboard bindings, individual pointer masks and the selected gamepad before calling `setButtons`. Each contact can release independently. The D-pad captures the pointer on press and recomputes both axes as it moves. Its center is neutral. Cancellation and lost capture release that pointer. Blur, page hide, pause and reset clear the keyboard and pointer masks. Only a changed combined mask updates the console buttons and the machine.

The browser remembers `gb_pad_layout_<id>` and `gb_pad_swap_<id>` separately. The swap changes only indices 0 and 1 on the Game Boy layout. IDs containing 8BitDo default to swapped, and the player can override this for each controller ID. Both layouts keep indices 2 and 3 available as B and A. Disconnecting a controller clears its mask before switching to another pad.

The active-high mask uses bits 0 through 7 for Right, Left, Up, Down, A, B, Select and Start. Releasing a binding preserves another binding for the same button. Losing keyboard focus clears held keys. The core converts the selected groups to active-low JOYP lines and checks for falling edges on both mask changes and selection writes.

### Joypad Register (0xFF00)

```
Bit 5: Select buttons (active low)
Bit 4: Select D-pad (active low)
Bit 3: Down / Start
Bit 2: Up / Select
Bit 1: Left / B
Bit 0: Right / A
```

Read sequence:
1. Write to select button or D-pad group
2. Read returns pressed buttons (0 = pressed)

### Interrupt Trigger

Joypad interrupt (IF bit 4) requested when any input line transitions high → low.

## CGB Double-Speed Mode

On CGB, KEY1 bit 0 arms a switch. STOP consumes its padding byte, clears the request, resets DIV and toggles the speed reported by KEY1 bit 7. The CPU waits up to 131,072 T-cycles at the new speed. An enabled interrupt can wake it early. Peripherals continue running, and the frame budget stays in LCD dots.

This models Nintendo's approximate 16 ms entering double speed and 32 ms returning to normal. The exact transition is still an approximation. Six Gambatte cases observe TIMA one count low. [Nintendo manual, speed switching](https://files.nekoblog.org/uploads/pdf/39999184-GameBoy-Programming-Manual.pdf#page=35) · [SameBoy CPU implementation](https://github.com/LIJI32/SameBoy/blob/master/Core/sm83_cpu.c)

## Persistence

`BrowserBattery` implements the [battery store](../src/cartridge.ts) using localStorage. Battery-backed RAM keeps the original `gb_sram_<game_title>` base64 format. MBC3 clocks use a separate `gb_rtc_<game_title>` JSON record with the live registers, timestamp and fractional milliseconds. Clock-only cartridges can save without RAM. Both records load on cartridge insertion. Only changed data is flushed before replacement and on `beforeunload` or `pagehide`. The browser tracks read failures separately for RAM and clock data to avoid overwriting inaccessible records. A failed flush leaves the current game loaded for retry. A malformed clock record cannot replace or invalidate the RAM record. Both keys still use the cartridge title, so same-title cartridges can share saves.

## Frame Timing

**Target:** 59.7275 FPS (16.74 ms per frame)

**Cycles per frame:**
- Normal speed: 70,224 cycles
- Double speed: 140,448 cycles

The host schedules a cancellable timeout after each frame. It advances the next deadline by a fractional frame duration to avoid accumulating timer rounding errors. The core budgets 70,224 LCD dots and carries instruction overshoot forward, including across a CPU speed switch.

## Audio Output

The APU accepts an optional `AudioSink`. With no sink, headless runs still advance the four channels and expose registers. With a sink, a sample accumulator adds the sink rate per dot and emits a stereo pair at each 4,194,304 threshold. Splitting long intervals at sample and sequencer boundaries keeps synthesis independent of CPU batch size.

`src/audio.ts` uses the AudioContext sample rate. At 48 kHz, six reusable blocks of 512 stereo frames limit queued and in-flight audio to 64 ms, plus the device's own latency. Playback starts with three blocks buffered. The worklet transfers consumed blocks back to the producer. The ScriptProcessor fallback uses the same queue and recycles blocks locally. Both paths fill underruns with silence and discard queued samples on pause, stop, reset and cartridge replacement.

The volume slider sets a separate gain after mixing. It defaults to 50%, smooths changes over 10 ms, and stores the chosen percentage in `gb_volume` when possible. The development page loads the compiled worklet relative to `dist/audio.js`. The [portable build](../scripts/build-app.mjs) bundles the worklet and its queue separately and embeds that module as a data URL in the page script. The resulting `dist/app/index.html` can play a cartridge without a server or any companion files.

## Accuracy Notes

The ts-GBC run under Node 22 with boot ROM bypass matched **226 of 247** checks. The default hardware runner fails on unexpected results. Each `GAP` is a tracked failure, excluded from the match count. Run `npm run test:hardware -- --strict` for a zero-gap requirement.

| Diagnostics | Model | Matched | Remaining differences |
| --- | --- | ---: | --- |
| Blargg CPU, instruction and memory timing | CGB | 15/15 | None in this set |
| Blargg sound | DMG and CGB | 24/24 | All 12 individual ROMs matched on each model |
| SameSuite APU | DMG and CGB-E target | 49/63 | 9 pulse frequency, envelope and sweep cases, 5 noise timing and restart cases |
| Acid2 | DMG and CGB | 2/2 | None at frames 60 and 120 |
| Mooneye timer, OAM DMA, interrupt/HALT, divider and serial | DMG | 32/32 | None in this set |
| Mooneye LCD timing | DMG | 11/12 | Mode 2 to HBlank with sprites |
| RTC3Test | CGB | 3/3 | Basic, range and sub-second reference screens matched using a controlled clock |
| Mealybug Tearoom | DMG-blob | 24/24 | All reference frames matched after shade normalization |
| Gambatte serial | CGB04C | 46/46 | Includes interrupt acknowledgement at both speeds |
| Gambatte speed change, selected divider, KEY1, LY and TIMA cases | CGB04C | 20/26 | Six timer boundaries during STOP |

Blargg sound tests publish status in cartridge RAM. SameSuite reports a CPU register signature. The selection includes two ROMs whose headers select DMG and 61 CGB cases. Seven tests specify other hardware revisions with incompatible expectations. The runner also fingerprints the result bytes in work RAM for the 14 known audio mismatches. [Blargg DMG sound](https://github.com/retrio/gb-test-roms/tree/c240dd7d700e5c0b00a7bbba52b53e4ee67b5f15/dmg_sound) · [Blargg CGB sound](https://github.com/retrio/gb-test-roms/tree/c240dd7d700e5c0b00a7bbba52b53e4ee67b5f15/cgb_sound) · [SameSuite model notes](https://github.com/LIJI32/SameSuite/tree/master/apu)

The runner compares Mealybug frames at the ROM's `LD B,B` breakpoint and Gambatte's rendered hexadecimal digits after 15 frames. The runner checks the SHA-256 hash of each normalized Mealybug frame against its upstream reference. Any change fails the run. These are software diagnostics, with no direct console measurements in this run. [Mooneye PPU](https://github.com/Gekkio/mooneye-test-suite/tree/443f6e1/acceptance/ppu) · [Mealybug references](https://github.com/mattcurrie/mealybug-tearoom-tests/tree/70e88fb90b59d19dfbb9c3ac36c64105202bb1f4/expected) · [Gambatte test runner](https://github.com/pokemon-speedrunning/gambatte-core/blob/d819bad196/test/testrunner.cpp)

### Not Implemented
- Serial cable communication with another device
- MBC5 rumble
- MBC7 accelerometer/EEPROM
- Super Game Boy commands
