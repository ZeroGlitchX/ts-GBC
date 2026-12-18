# ts-GBC · Game Boy Color Emulator

One Game Boy Color handheld for original Game Boy (DMG), dual-compatible and Game Boy Color (CGB) cartridges. The browser chooses compatibility or native color mode from the cartridge header. The machine and browser host use strict TypeScript and build to native ES modules. The same machine runs in Node.js without a canvas, audio device or browser globals.

![ts-GBC in standby with a purple handheld, a lighthouse at sunset and the color palette controls](docs/console.png)

## Features

### Core Emulation
- **CPU:** Sharp LR35902 (Z80-like) with device clocks advanced at CPU bus accesses
- **PPU:** Pixel FIFO, variable drawing time, per-plane tile reads and mid-scanline DMG register changes
- **APU:** 4-channel audio (2 square, wave, noise) with frame sequencer
- **Timer:** DIV, TIMA, TMA, TAC with divider-edge counting and overflow reload
- **Serial:** Divider-driven internal clock with CGB fast mode and transfer interrupts
- **DMA:** OAM DMA and CGB general-purpose and HBlank transfers with CPU stalls

### Display
- Native 160 × 144 canvas that scales to 480 × 432 on desktop and fits smaller screens
- Automatic Color boot palettes, 12 manual palettes, Olive and Gray for original Game Boy games
- RGB555 internal format with proper 8-bit conversion
- Double-buffered rendering for smooth output
- Pixelated scaling for authentic appearance

### Audio
- Independent left and right routing and gain for the four sound channels
- Divider-driven length, sweep and envelope clocks at both CPU speeds
- Native device sample rate, with bounded stereo buffering and an AudioWorklet or ScriptProcessor backend
- A separate player volume control with a saved preference

### Input
- Playable handheld controls with multi-touch, mouse, keyboard and gamepad support
- Optional joypad debug overlay
- Joypad interrupt on button press

### Cartridge Support
- **Mappers:** ROM-only, MBC1, MBC2, MBC3, MBC5, MMM01, Wisdom Tree, Generic
- **Save states** with nine persistent slots per game and a quick checkpoint for the current session
- **Battery saves:** Automatic persistence to localStorage, with a separate clock record for MBC3 timer cartridges
- **Boot ROMs:** Optional DMG, SGB, SGB2, and CGB boot ROM support
- **GBX format:** Extended ROM metadata parsing

### Game Boy Color
- KEY1 and STOP speed changes with a timed CPU pause
- 16KB VRAM with bank switching
- 32KB WRAM with bank switching
- 15-bit color palettes

## Quick Start

[Download ts-GBC.html](https://github.com/ZeroGlitchX/ts-GBC/releases/latest/download/ts-GBC.html) and open it in your browser. Select **Load ROM** or drop your own `.gb`, `.gbc` or `.gbx` file onto the screen. No installation or server is required. Games and saves stay on your device.

To build from source, use Node.js 22 and npm.

```sh
npm ci
npm run build
```

Open **`dist/app/index.html`** directly in a browser or copy that single file to a static host. It includes the emulator, styles, startup artwork, [Press Start 2P font and license](assets/press-start-2p-LICENSE.txt), and stereo audio worklet. Select a local cartridge or drop it on the screen. Game ROMs and saves stay out of the build. When moving the file or switching hosts, the browser may use a different storage area for saves and preferences.

For development, `npm run build:modules` compiles only the TypeScript modules. Run `python3 -m http.server 8000` in the project root and open `http://localhost:8000/index.htm`. Run `npm run build` again to refresh the standalone page.

### Running the machine directly

After building, import the machine in an ES module at the project root. For example, this advances a cartridge by one frame with Start held.

```js
import { readFileSync } from 'node:fs';
import { Button, Gameboy } from './dist/gameboy.js';

const gb = new Gameboy({ hardware: 'cgb' });
if (!gb.loadRom(readFileSync(process.argv[2]))) throw new Error(gb.lastLoadError);
gb.setButtons(Button.start);
const frame = gb.runFrame();
gb.setButtons(0);
console.log(gb.header.title, frame.length);
```

Omit the hardware option for model-specific tests. In that configuration, monochrome cartridges run on the original DMG model.

`setButtons()` replaces the entire pressed mask. Combine buttons with `|`. The returned frame is a 160 × 144 RGB555 `Uint16Array` owned by the PPU. Use `frame.slice()` to keep a copy across frames. Headless saves live in memory for the current cartridge. Supply a battery store to persist them. See the [machine and browser interfaces](docs/TECHNICAL.md#core-components) for clock and audio options.

### Verification

```sh
npm run typecheck
npm test
npm run test:hardware
```

`npm run typecheck` checks the full project, then the machine and its dependencies with browser types excluded. The offline tests cover banking, saves, MBC3 clocks, input, scheduling, RGB555 conversion, timer reloads, speed changes, serial transfers, DMA, startup video memory, LCD timing, stereo mixing and audio playback. The hardware runner downloads checksum-pinned fixtures on first use and caches them in `.cache/hardware/`. It requires `tar` and `unzip`.

**ts-GBC matches 226 of 247 hardware checks** with the boot ROM bypassed. All 24 Mealybug DMG screens match, up from 2 in Phase 4. The 21 remaining gaps cover one LCD timing case, 14 sound cases and six Color speed-switch cases. A `GAP` is a mismatch with the hardware reference. Unexpected results, missing fixtures and timeouts fail the command. Use `npm run test:hardware -- --strict` to fail on known gaps too. [Breakdown and limitations](docs/TECHNICAL.md#accuracy-notes)

- Blargg covers 11 CPU instruction groups, instruction duration, and three memory-access timings. [Blargg ROMs](https://github.com/retrio/gb-test-roms/tree/c240dd7d700e5c0b00a7bbba52b53e4ee67b5f15)
- Audio checks cover 24 Blargg sound ROMs and 63 [SameSuite APU tests](https://github.com/LIJI32/SameSuite/tree/master/apu), including PCM output, channel timing and wave RAM.
- Acid2 compares the DMG and CGB screens at frames 60 and 120. The DMG comparison normalizes the four gray levels. [DMG reference](https://github.com/mattcurrie/dmg-acid2) · [CGB reference](https://github.com/mattcurrie/cgb-acid2)
- Mooneye checks DMG timer, OAM DMA, interrupts, HALT, startup divider, serial alignment and LCD timing. [Mooneye revision 443f6e1](https://github.com/Gekkio/mooneye-test-suite/tree/443f6e1/acceptance)
- RTC3Test, Mealybug and Gambatte check MBC3 clock behavior, mid-scanline graphics, CGB serial timing and speed changes. [Test ROM bundle v7.0](https://github.com/c-sp/game-boy-test-roms/releases/tag/v7.0)

### Standby artwork

Edit the 160 × 144 [PNG master](assets/standby.png) and export [standby.webp](assets/standby.webp) at the same dimensions. You can choose your own compression in an image editor. For a lossless export, `npm run build:art` uses ImageMagick 7 with WebP support. It checks the dimensions and pixels before replacing the WebP.

Run `npm run build` to embed your WebP unchanged. Automatic color displays the decoded image. The [palette preview](src/standby.ts) preserves the lighthouse’s original background and sprite shades and uses brightness for unfamiliar colors.

## Controls

Use the moon or sun button beside the title (beside the cartridge status on phones) to switch between light and dark mode. The page starts in light mode and remembers your choice when browser storage is available. The handheld and game colors stay the same. Use **Display** to change the game colors separately.

| Button | Keyboard |
|--------|----------|
| D-Pad | Arrow Keys |
| A | Z |
| B | X |
| Start | Enter |
| Select | Shift or Backspace |

Tap the startup screen or **Load ROM** to choose a file. You can also drop a ROM on the display. The handheld stays upright with the controls below the screen, even when you rotate your phone. The menu sits to the right on wide screens and below the handheld on narrow screens. Slide across the D-pad to change directions or hold a diagonal. Another finger can hold A or B at the same time.

The screen takes keyboard focus when a game starts or resumes. Click it to return from the page controls. You can also tab to a handheld button and hold Space or Enter. The key labels light up as you use the keyboard, on-screen controls or gamepad.

Use **Eject** beside the cartridge status to stop playback and return to the lighthouse. If battery RAM or clock data cannot be saved, the cartridge stays loaded so you can retry.

### Save states

Open a game, choose a slot in the **State** row and press **Save**. To return to that point, open the same game in the same browser and press **Load** for that slot. Saving again replaces that slot. The handheld stays paused if you load while paused.

| Action | Save | Load |
|---|---|---|
| Quick checkpoint | F5 | F8 |
| Numbered slot | Shift + 1–9 | 1–9 |

- **Slots 1–9** persist in browser storage for each cartridge. You can rename the ROM. Different revisions have separate slots. Clearing site data removes them.
- **Quick** works in memory even if storage is blocked. Reset keeps it. Ejecting, reloading the page or opening another cartridge clears it.
- **In-game saves** work separately. Loading a state preserves the latest battery save on disk and restores the checkpoint’s cartridge RAM in memory. Later in-game writes can update the battery save. A timer cartridge resumes its clock from the checkpoint.

### Display

**Pixel** keeps sharp edges, **Smooth** blends neighboring pixels and **CRT** adds scanlines and shading. These filters work with every cartridge and the standby screen. They leave the selected palette and the original 160 × 144 pixels intact.

| Cartridge | Palette |
|---|---|
| Game Boy | Color with automatic palette selection, or choose Olive or Gray |
| Dual-compatible GB + GBC | Native color |
| GBC only | Native color |

For an original cartridge, **Automatic** uses the title and licensee to select the Color startup palettes. The background and two sprite palettes can all differ. Unrecognized games receive the standard fallback. The **Color preset** menu also offers the twelve combinations originally available through the D-pad and A/B at startup. Changes appear immediately, including when paused.

The lighthouse scene on the standby screen previews your selection. A saved choice takes precedence when opening a cartridge. With browser storage available, each original game's settings follow the ROM even if you rename the file. Changing a display preference leaves the game's clock, audio and battery save alone.

**Volume** controls playback independently of the cartridge's own mix. It starts at 50%. The speaker button toggles **Mute** without moving the slider. Adjusting the slider restores sound. The browser remembers the slider level when local storage is available.

### Gamepads

Press a button on each controller, then open **Gamepad → Set up**. **Automatic** follows the last pad used. Pin a device to keep that selection across reconnects. Setup pauses a running game and keeps the selected controller fixed during a test.

Select a slot and press a control to reassign it. An occupied input trades places with the old assignment. **Test buttons** walks through the directions, A, B, Select, Start and both shoulders. Release each control before the next, use **Back** to retry or **Skip** for a missing shoulder, then **Apply** to accept the draft. You can assign shoulders manually.

**Done** returns to the game. The browser remembers the layout and **Swap primary A/B** by controller ID. Each layout and swap setting keeps its own custom mapping. **Restore defaults** restores the active preset.

| Layout | A | B |
| --- | --- | --- |
| Game Boy | 1 or 3 | 0 or 2 |
| Game Boy with Swap primary A/B | 0 or 3 | 1 or 2 |
| NES compatible | 0 or 3 | 1 or 2 |

**8BitDo** devices start with the primary swap enabled when the browser ID contains `8BitDo`. If your controller mode reports the opposite order, toggle **Swap primary A/B** under the Game Boy layout. The NES layout ignores this switch.

Both layouts accept Select/Start on 8/9 or 10/11 and directions on the D-pad or first two axes. Open **Debug** to check raw button numbers, axes and mapped actions before loading a ROM or while paused.

## Supported ROM Formats

| Format | Extension | Support |
|--------|-----------|---------|
| Game Boy | `.gb` | Compatibility mode |
| Game Boy Color | `.gbc` | Native color |
| GBX (extended) | `.gbx` | Header selects mode |
| Game Boy Sound | `.gbs` | Detection only |

## Inside ts-GBC

![The Game Boy Color CPU accesses banked memory and the cartridge. Separate display timing keeps the LCD steady at either CPU speed.](assets/gbc-architecture.svg)

The cartridge header selects original Game Boy compatibility or native color mode. In double-speed mode the CPU can do more work during each scanline. The LCD still takes 456 dots per line. See the [hardware overview](docs/TECHNICAL.md#system-architecture).

## Project Structure

```
ts-gbc/
├── index.htm              # Web UI entry point
├── styles.css             # Responsive handheld and control panel
├── assets/                # Standby artwork, font and license
├── README.md              # This file
├── docs/TECHNICAL.md           # Architecture documentation
├── dist/                  # Generated browser modules and app/index.html
├── scripts/build-app.mjs  # Standalone HTML bundler
├── tests/                 # Integration and hardware diagnostics
├── src/
│   ├── main.ts            # Page controls, file loading and debug overlay
│   ├── browser.ts         # Input, frame loop and saves
│   ├── saveState.ts       # Binary checkpoint format and validation
│   ├── display.ts         # RGB555 conversion and DMG palettes
│   ├── standby.ts         # Palette mapping for standby images
│   ├── padSetup.ts        # Device selection, live monitor and guided test
│   ├── padBindings.ts     # Per-controller input mapping
│   ├── gamepads.ts        # Game Boy and NES-compatible gamepad layouts
│   ├── cartridge.ts       # Prepare cartridge metadata and memory
│   ├── gameboyHeader.ts   # Cartridge header fields
│   ├── gameboy.ts         # Browser-independent machine and memory bus
│   ├── cpu.ts             # LR35902 CPU (~1,630 lines)
│   ├── ppu.ts             # Pixel renderer, LCD dimensions and timing
│   ├── apu.ts             # Sound channels, frame sequencer and stereo mixer
│   ├── timer.ts           # Timer subsystem
│   ├── dmaController.ts   # OAM DMA & HDMA
│   ├── audio.ts           # Browser playback and stereo queue
│   ├── audio-worklet.ts   # Web Audio processor
│   ├── bootRoms.ts        # DMG/SGB/CGB boot ROMs
│   ├── gbxFooter.ts       # GBX metadata parser
│   ├── gbsHeader.ts       # GBS format parser
│   ├── eeprom93lc56.ts    # MBC7 EEPROM (partial)
│   └── mappers/           # Cartridge banking
│       ├── mapperFactory.ts
│       ├── baseMapper.ts
│       ├── romMapper.ts
│       ├── mbc1Mapper.ts
│       ├── mbc2Mapper.ts
│       ├── mbc3Mapper.ts
│       ├── mbc5Mapper.ts
│       ├── mmm01Mapper.ts
│       ├── wisdomTreeMapper.ts
│       ├── gbsMapper.ts
│       └── genericMapper.ts
└── roms/                  # Test ROM collection
```

## Browser Requirements

- ES6 module support
- Web Audio API (AudioContext)
- Canvas 2D rendering, CSS container units and Pointer Events
- localStorage (for saves)
- Gamepad API (optional)

The browser build has no external runtime dependencies.

## Known Limitations

- **Audio:** Some CGB envelope, frequency sweep and noise timing cases still differ. Cartridge VIN input is unsupported.
- **Timing:** One sprite interrupt case and six speed-switch timer cases differ from the current hardware references.
- **MBC5 Rumble:** Rumble motor not implemented
- **MBC7 Sensors:** Accelerometer not implemented
- **Serial link:** No cable peer. Internal transfers receive ones and external transfers wait for a clock.
- **GBS playback:** Detected but not executable
- **Super Game Boy:** Border/palette commands not implemented

## Performance

- **Target:** 59.7275 FPS (authentic Game Boy refresh rate)
- **CPU clock:** 4.19 MHz (8.39 MHz in CGB double-speed mode)
- **Audio:** Device sample rate with up to six queued stereo blocks (about 64 ms)
- **Timing:** The hardware runner checks CPU instruction durations and memory-access timing in CGB mode.

## License

This project is provided for educational and personal use.
