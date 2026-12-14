import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { GameboyModel, Button, Gameboy, TARGET_FPS } from '../dist/gameboy.js';
import { compatibilityBoot, manualPalette } from '../dist/bootRoms.js';
import { BrowserBattery } from '../dist/browser.js';
import { makeBrowser, storage } from './browser.mjs';

function withBattery(saves, now) {
    const store = storage(saves);
    return new Gameboy({ battery: new BrowserBattery(() => store), now });
}

function cartridge(title = 'TEST', cartType = 0, cgb = false) {
    const bytes = new Uint8Array(0x8000);
    bytes.set([0xc3, 0x50, 0x01], 0x100); // JP $0150
    bytes.set(new TextEncoder().encode(title), 0x134);
    bytes[0x143] = cgb ? 0x80 : 0;
    bytes[0x147] = cartType;
    bytes[0x149] = cartType === 3 ? 2 : 0;
    bytes.set([0x18, 0xfe], 0x150); // JR to itself
    return bytes;
}

test('the portable page embeds the UI, styles and standalone stereo worklet', async () => {
    const html = await readFile(new URL('../dist/app/index.html', import.meta.url), 'utf8');
    assert.match(html, /<script type="module">/);
    assert.match(html, /<style>.*?\.handheld/s);
    assert.match(html, /data:font\/woff2;base64,/);
    assert.match(html, /SIL OPEN FONT LICENSE/);
    assert.match(html, /id="rom-file"/);
    assert.match(html, /id="theme-toggle"/);
    assert.doesNotMatch(html, /<(?:link|script|img)\b[^>]*\s(?:src|href)=["'](?!data:)/i);
    assert.doesNotMatch(html, /audio-worklet\.js|\.\/dist\//);
    const source = html.match(/data:text\/javascript;base64,([\w+/=]+)/)?.[1];
    assert.ok(source);
    const worklet = Buffer.from(source, 'base64').toString('utf8');
    assert.match(worklet, /registerProcessor\(["']gb-audio-processor["']/);
    assert.doesNotMatch(worklet, /\bimport\s*[{("'*]/);
});

test('standby previews all four shades and restores the original color scene', () => {
    const { browser, frames } = makeBrowser();
    browser.display.redraw();
    const original = frames.at(-1).data.slice();
    const colorCount = () => new Set(new Uint32Array(frames.at(-1).data.buffer)).size;
    assert.ok(colorCount() > 4);
    browser.setDisplay('gray');
    assert.equal(colorCount(), 4);
    const gray = frames.at(-1).data.slice();
    browser.setDisplay('olive');
    assert.equal(colorCount(), 4);
    assert.notDeepEqual(frames.at(-1).data, gray);
    browser.setDisplay('color', 0);
    assert.deepEqual(frames.at(-1).data, original);
    assert.equal(browser.running, false);
});

test('scripted button input and legacy battery data survive cartridge replacement', () => {
    const original = Buffer.alloc(8192, 0x7b);
    const saves = new Map([['gb_sram_SAVE TEST', original.toString('base64')]]);
    const rom = cartridge('SAVE TEST', 3);
    // Enable cart RAM, select the action keys, copy JOYP to $A001 in a loop.
    rom.set([0x3e, 0x0a, 0xea, 0, 0, 0x3e, 0x10, 0xe0, 0, 0xf0, 0, 0xea, 1, 0xa0, 0x18, 0xf9], 0x150);
    const gb = withBattery(saves);
    assert.ok(gb.loadRom(rom));
    for (const [mask, expected] of [[Button.a, 14], [Button.a | Button.b, 12], [Button.b, 13]]) {
        gb.setButtons(mask);
        gb.runFrame();
        assert.equal(gb.read(0xa001) & 15, expected);
    }
    gb.write(0xa002, 0x42);
    const header = gb.header;
    assert.equal(gb.loadRom(new Uint8Array(3)), false);
    assert.equal(gb.header, header);
    assert.equal(gb.read(0xa002), 0x42);
    const gbs = new Uint8Array(0x70);
    gbs.set([0x47, 0x42, 0x53, 1, 2]);
    assert.equal(gb.loadRom(gbs), false);
    assert.equal(gb.gbsHeader.trackCount, 2);
    assert.equal(gb.header, header);

    assert.ok(gb.loadRom(cartridge('NEXT')));
    assert.equal(gb.cartRam, null);
    original[1] = 0xdd;
    original[2] = 0x42;
    assert.equal(saves.get('gb_sram_SAVE TEST'), original.toString('base64'));
    assert.ok(gb.loadRom(rom));
    gb.write(0, 0x0a);
    assert.equal(gb.read(0xa002), 0x42);
});

test('a storage write failure keeps the outgoing game and its RAM available', () => {
    const store = storage();
    const gb = new Gameboy({ battery: new BrowserBattery(() => store) });
    assert.ok(gb.loadRom(cartridge('FIRST', 3)));
    store.setItem = () => { throw new Error('storage full'); };
    assert.ok(gb.loadRom(cartridge('FIRST', 3))); // An untouched save needs no write.
    gb.write(0, 0x0a);
    gb.write(0xa000, 0xac);
    assert.equal(gb.loadRom(cartridge('SECOND')), false);
    assert.equal(gb.header.title, 'FIRST');
    assert.equal(gb.read(0xa000), 0xac);
});

test('MBC3 clock selectors never alias battery RAM, even on timerless cartridges', () => {
    const ram = Buffer.alloc(0x8000, 0x5a).toString('base64');
    for (const type of [0x10, 0x13]) {
        const rom = cartridge('BANKS', type);
        rom[0x149] = 3;
        const saves = new Map([['gb_sram_BANKS', ram]]);
        const gb = withBattery(saves);
        assert.ok(gb.loadRom(rom));
        gb.write(0x4000, 8);
        gb.write(0xa000, 57);
        assert.equal(gb.read(0xbfff), 0xff);
        gb.write(0, 0x0a);
        for (const bank of [4, 7, 8, 9, 10, 11, 12, 13, 255]) {
            gb.write(0x4000, bank);
            gb.write(0xbfff, 1);
            assert.equal(gb.read(0xa000), type === 0x10 && bank >= 8 && bank <= 12 ? 1 : 0xff);
        }
        for (let bank = 0; bank < 4; bank++) {
            gb.write(0x4000, bank);
            assert.equal(gb.read(0xbfff), 0x5a);
        }
        assert.equal(gb.cartRamDirty, false);
        assert.ok(gb.loadRom(cartridge('OTHER')));
        assert.equal(saves.get('gb_sram_BANKS'), ram);
        assert.equal(saves.has('gb_rtc_BANKS'), type === 0x10);
    }
});

test('MBC3 snapshots, halt and sticky carry survive reset and clock-only reload', () => {
    let now = 1000;
    const saves = new Map();
    const gb = withBattery(saves, () => now);
    const rom = cartridge('CLOCK', 0x0f);
    const write = (bank, value) => {
        gb.write(0x4000, bank);
        gb.write(0xa000, value);
    };
    const read = () => [8, 9, 10, 11, 12].map(bank => {
        gb.write(0x4000, bank);
        return gb.read(0xbfff);
    });
    const latch = () => {
        gb.write(0x6000, 0);
        gb.write(0x6000, 1);
    };
    assert.ok(gb.loadRom(rom));
    assert.equal(gb.cartRam, null);
    gb.write(0, 0x0a);
    const lastSecond = [59, 59, 23, 255, 1];
    lastSecond.forEach((v, i) => write(8 + i, v));
    latch();
    now += 1250;
    gb.write(0x6000, 1); // No 0 -> 1 transition.
    assert.deepEqual(read(), lastSecond);
    latch();
    assert.deepEqual(read(), [0, 0, 0, 0, 0x80]);
    write(12, 0xfe); // Halt, retain carry, mask unused bits.
    assert.equal(read()[4], 0x80);
    assert.ok(gb.loadRom(cartridge('NEXT')));
    assert.deepEqual([...saves.keys()], ['gb_rtc_CLOCK']);
    now += 86400000;
    assert.ok(gb.loadRom(rom));
    gb.write(0, 0x0a);
    assert.deepEqual(read(), [0, 0, 0, 0, 0xc0]);
    write(12, 0x80);
    now += 749;
    latch();
    assert.equal(read()[0], 0);
    now++;
    gb.powerOn();
    gb.write(0, 0x0a);
    assert.deepEqual(read(), [1, 0, 0, 0, 0x80]);
    write(12, 0);
    assert.ok(gb.loadRom(cartridge('NEXT')));
    now += 256 * 86400000;
    assert.ok(gb.loadRom(rom));
    gb.write(0, 0x0a);
    assert.deepEqual(read(), [1, 0, 0, 0, 1]);
});

test('a bad clock record leaves SRAM readable and a failed clock save can be retried', () => {
    const rom = cartridge('BOTH', 0x10);
    rom[0x149] = 2;
    const saves = new Map([['gb_sram_BOTH', Buffer.alloc(8192, 42).toString('base64')], ['gb_rtc_BOTH', '{}']]);
    const store = storage(saves);
    const gb = new Gameboy({ battery: new BrowserBattery(() => store) });
    assert.ok(gb.loadRom(rom));
    gb.write(0, 0x0a);
    assert.equal(gb.read(0xa000), 42);
    gb.write(0xa000, 67);
    gb.write(0x4000, 9);
    gb.write(0xa000, 17);
    const write = store.setItem;
    store.setItem = (key, value) => {
        if (key === 'gb_rtc_BOTH') throw new Error('storage full');
        write(key, value);
    };
    assert.equal(gb.loadRom(cartridge()), false);
    assert.equal(gb.header.title, 'BOTH');
    assert.equal(gb.read(0xa000), 17);
    store.setItem = write;
    assert.ok(gb.loadRom(rom));
    gb.write(0, 0x0a);
    assert.equal(gb.read(0xa000), 67);
    gb.write(0x4000, 9);
    assert.equal(gb.read(0xa000), 17);
});

test('GBX overrides the header and MBC1M uses the low four ROM bank bits', () => {
    const payload = new Uint8Array(32 * 0x4000);
    for (let bank = 0; bank < 32; bank++) payload.fill(bank, bank * 0x4000, (bank + 1) * 0x4000);
    payload.set(cartridge(), 0);
    payload[0x40104] = 0x81; // A mismatched second logo isolates GBX override.
    const gbx = new Uint8Array(payload.length + 64);
    gbx.set(payload);
    const footer = gbx.subarray(payload.length);
    footer.set(new TextEncoder().encode('MB1M'));
    footer[4] = 1;
    const words = new DataView(footer.buffer, footer.byteOffset);
    words.setUint32(8, payload.length);
    words.setUint32(12, 0x8000);
    words.setUint32(48, 64);
    words.setUint32(52, 1);
    footer.set(new TextEncoder().encode('GBX!'), 60);
    const gb = new Gameboy();
    assert.ok(gb.loadRom(gbx));
    assert.equal(gb.gbxFooter.mapperId, 'MB1M');
    assert.equal(gb.hasBattery, true);
    assert.equal(gb.prgRomSize, payload.length);
    assert.equal(gb.cartRam.length, 0x8000);
    gb.write(0x4000, 1);
    gb.write(0x2000, 2);
    assert.equal(gb.read(0x4000), 18);
    words.setUint32(8, 0xffffffff);
    assert.equal(gb.loadRom(gbx), false);
    assert.equal(gb.read(0x4000), 18);
    payload[0x147] = 1;
    payload.set(payload.subarray(0x104, 0x134), 0x40104);
    assert.ok(gb.loadRom(payload));
    assert.ok(gb.isMbc1m);
});

test('DMG ignores fast SC, cancellation stops shifting and external clock waits', () => {
    const gb = new Gameboy();
    assert.ok(gb.loadRom(cartridge()));
    gb.write(0xff04, 0);
    gb.write(0xff0f, 0);
    gb.write(0xff02, 0x83);
    gb.cpu.advanceCycles(511);
    assert.equal(gb.read(0xff01), 0);
    gb.cpu.advanceCycles(1);
    assert.equal(gb.read(0xff01), 1);
    for (const control of [1, 0x80]) {
        gb.write(0xff02, control);
        gb.cpu.advanceCycles(4096);
        assert.equal(gb.read(0xff02), control | 0x7e);
        assert.equal(gb.read(0xff01), 1);
        assert.equal(gb.read(0xff0f) & 8, 0);
    }
    gb.write(0xff4d, 1);
    assert.equal(gb.handleStop(), false);
    assert.equal(gb.read(0xff4d), 0xff);
});

test('serial start and DIV writes use the current divider phase', () => {
    const gb = new Gameboy();
    assert.ok(gb.loadRom(cartridge('SERIAL', 0, true)));
    gb.write(0xff04, 0);
    gb.cpu.advanceCycles(5);
    gb.write(0xff02, 0x83);
    gb.cpu.advanceCycles(7); // One SCK edge and divider bit 2 high.
    assert.equal(gb.read(0xff01), 0);
    gb.write(0xff04, 0);
    assert.equal(gb.read(0xff01), 1);
    gb.cpu.advanceCycles(3);
    gb.write(0xff04, 0); // Divider bit 2 low, no edge.
    gb.cpu.advanceCycles(15);
    assert.equal(gb.read(0xff01), 1);
    gb.cpu.advanceCycles(1);
    assert.equal(gb.read(0xff01), 3);
});

test('KEY1 + STOP consumes the padding byte, resets DIV and waits in the new clock domain', () => {
    const rom = cartridge('SWITCH', 0, true);
    rom.set([0x10, 0, 0x10, 0, 0x10, 0, 0], 0x100);
    const gb = new Gameboy();
    assert.ok(gb.loadRom(rom));
    const cpu = gb.cpu;
    for (const speed of [2, 1]) {
        const pc = cpu.pc;
        gb.write(0xff4d, 1);
        cpu.step();
        assert.equal(gb.read(0xff4d), speed === 2 ? 0xfe : 0x7e);
        assert.equal(gb.read(0xff04), 0);
        const start = gb.frameDots;
        for (let i = 0; i < 0x20000 - 4; i += 4) cpu.step();
        assert.equal(cpu.halted, true);
        assert.equal(gb.read(0xff04), 0xff);
        cpu.step();
        assert.equal(cpu.halted, false);
        assert.equal(cpu.pc, pc + 2);
        assert.equal(gb.frameDots - start, 0x20000 / speed);
    }
    gb.write(0xff4d, 1);
    cpu.step();
    assert.ok(cpu.halted);
    gb.write(0xffff, 8);
    gb.write(0xff0f, 8);
    cpu.step();
    assert.equal(cpu.halted, false);
    assert.equal(cpu.pc, 0x107);
    gb.powerOn();
    assert.equal(gb.read(0xff4d), 0x7e);
    assert.equal(cpu.serialize().speedSwitchCycles, 0);
});

test('a frame accounts for a mid-frame KEY1 speed switch with the LCD disabled', t => {
    const gb = new Gameboy();
    const rom = cartridge('SPEED', 0, true);
    rom.set([0x3e, 0x01, 0xe0, 0x4d, 0x10, 0x00, 0x18, 0xfe], 0x150); // KEY1, STOP, JR
    assert.ok(gb.loadRom(rom));
    gb.write(0xff40, 0);
    const start = gb.cpu.cycleCount;
    let normalCycles;
    const switchSpeed = gb.handleStop.bind(gb);
    t.mock.method(gb, 'handleStop', () => {
        normalCycles = gb.cpu.cycleCount - start;
        return switchSpeed();
    });
    gb.runFrame();
    assert.ok(gb.doubleSpeed);
    const ticks = gb.cpu.cycleCount - start;
    const dots = normalCycles + (ticks - normalCycles) / 2;
    assert.equal(dots, 70224 + gb.frameDots);
    assert.ok(gb.frameDots >= 0 && gb.frameDots < 6);
    for (let i = 0; i < 8; i++) gb.runFrame();
    assert.equal(normalCycles + (gb.cpu.cycleCount - start - normalCycles) / 2, 9 * 70224 + gb.frameDots);
});

test('eject cancels playback, releases inputs and restores the standby preview', async () => {
    const pad = { id: 'pad', index: 0, connected: true, buttons: [], axes: [-1, 0] };
    const { browser, frames, key, pending } = makeBrowser([pad]);
    browser.display.redraw();
    const standby = frames.at(-1).data.slice();
    const changes = [];
    browser.onButtonsChanged = mask => changes.push(mask);
    const rom = cartridge('COLOR', 0, true);
    assert.ok(browser.loadRom(rom));
    key('keydown', 'KeyZ');
    browser.setPointer(1, Button.b);
    assert.equal(changes.at(-1), Button.left | Button.a | Button.b);
    await browser.saveState();
    assert.ok(browser.eject());
    assert.equal(changes.at(-1), 0);
    assert.equal(browser.running, false);
    assert.equal(browser.paused, false);
    assert.equal(pending.size, 0);
    assert.equal(browser.machine.cartridge, null);
    assert.equal(browser.machine.mapper, null);
    assert.deepEqual(frames.at(-1).data, standby);
    browser.setDisplay('olive');
    assert.notDeepEqual(frames.at(-1).data, standby);
    assert.ok(browser.loadRom(rom));
    await assert.rejects(browser.loadState(), /No quick save/);
    browser.togglePause();
    assert.ok(browser.eject());
    assert.equal(browser.paused, false);
    assert.equal(pending.size, 0);
});

test('eject protects unsaved battery RAM and retries without losing the game', () => {
    const { browser, host, pending } = makeBrowser();
    const rom = cartridge('KEEP', 3);
    assert.ok(browser.loadRom(rom));
    const gb = browser.machine;
    gb.write(0, 0x0a);
    gb.write(0xa000, 0xac);
    const store = host.localStorage;
    host.localStorage = { ...store, setItem: () => { throw new Error('storage full'); } };
    assert.equal(browser.eject(), false);
    assert.ok(browser.running);
    assert.equal(pending.size, 1);
    assert.equal(gb.read(0xa000), 0xac);
    host.localStorage = store;
    assert.ok(browser.eject());
    assert.equal(gb.battery, null);
    assert.ok(browser.loadRom(rom));
    gb.write(0, 0x0a);
    assert.equal(gb.read(0xa000), 0xac);
});

test('rapid pause, resume, replacement and reset leave one scheduled callback', () => {
    const { browser, pending, frames, host } = makeBrowser();
    let now = 100;
    host.performance.now = () => now;
    assert.ok(browser.loadRom(cartridge()));
    assert.equal(frames.length, 1);
    assert.equal(pending.size, 1);
    const [[id, first]] = pending;
    assert.ok(Math.abs(first.delay - 1000 / TARGET_FPS) < 1e-9);
    pending.delete(id);
    now += 16;
    first.callback();
    const [next] = pending.values();
    assert.ok(Math.abs(next.delay + 16 - 2000 / TARGET_FPS) < 1e-9);
    assert.equal(frames[0], frames[1]); // Canvas storage is reused.
    assert.equal(browser.loadRom(new Uint8Array(3)), false);
    assert.deepEqual([...pending.values()], [next]);
    browser.togglePause();
    assert.equal(pending.size, 0);
    assert.equal(browser.loadRom(new Uint8Array(3)), false);
    assert.ok(browser.paused);
    browser.togglePause();
    browser.reset();
    browser.start();
    assert.equal(browser.machine.frameCount, 1);
    assert.equal(pending.size, 1);
    assert.ok(browser.loadRom(cartridge('NEXT')));
    assert.equal(browser.machine.header.title, 'NEXT');
    assert.equal(pending.size, 1);
    browser.stop();
    assert.equal(pending.size, 0);
});

test('DIV and TAC edges share the four-T-cycle timer reload and IRQ window', () => {
    const gb = new Gameboy();
    assert.ok(gb.loadRom(cartridge()));
    for (const trigger of [0xff04, 0xff07]) {
        gb.write(0xff07, 0);
        gb.write(0xff04, 0);
        gb.write(0xff06, 0x81);
        gb.write(0xff05, 0xff);
        gb.write(0xff0f, 0);
        gb.write(0xff07, 5);
        gb.cpu.advanceCycles(8); // Selected divider bit is high.
        gb.write(trigger, 0);
        gb.cpu.advanceCycles(3);
        assert.equal(gb.read(0xff05), 0);
        assert.equal(gb.read(0xff0f) & 4, 0);
        gb.cpu.advanceCycles(1);
        assert.equal(gb.read(0xff05), 0x81);
        assert.equal(gb.read(0xff0f) & 4, 4);
        gb.write(0xff05, 0x99);
        assert.equal(gb.read(0xff05), 0x81);
        gb.write(0xff06, 0xab);
        assert.equal(gb.read(0xff05), 0xab);
        gb.cpu.advanceCycles(4);
    }
});

for (const doubleSpeed of [false, true]) {
    const speed = doubleSpeed ? 2 : 1;

    test('CGB normal and fast serial transfers finish on the eighth bit at ' + speed + 'x', () => {
        const gb = new Gameboy();
        assert.ok(gb.loadRom(cartridge('SERIAL', 0, true)));
        if (doubleSpeed) {
            gb.write(0xff4d, 1);
            assert.ok(gb.handleStop());
        }
        for (const [control, cycles] of [[0x81, 4096], [0x83, 128]]) {
            gb.write(0xff0f, 0);
            gb.write(0xff04, 0);
            gb.write(0xff01, 0);
            gb.write(0xff02, control);
            const dots = gb.frameDots;
            gb.cpu.advanceCycles(cycles - 1);
            assert.equal(gb.read(0xff01), 0x7f);
            assert.equal(gb.read(0xff02), control | 0x7c);
            assert.equal(gb.read(0xff0f) & 8, 0);
            gb.cpu.advanceCycles(1);
            assert.equal(gb.read(0xff01), 0xff);
            assert.equal(gb.read(0xff02), (control & 3) | 0x7c);
            assert.equal(gb.read(0xff0f) & 8, 8);
            assert.equal(gb.frameDots - dots, cycles / speed);
        }
    });

    function dmaMachine() {
        const gb = new Gameboy();
        assert.ok(gb.loadRom(cartridge('VRAM DMA', 0, true)));
        if (doubleSpeed) {
            gb.write(0xff4d, 1);
            assert.equal(gb.handleStop(), true);
        }
        for (let i = 0; i < 48; i++) gb.write(0xc000 + i, 0x40 + i);
        gb.write(0xff51, 0xc0);
        gb.write(0xff52, 0x0f); // Low nibble ignored.
        gb.write(0xff53, 0xe0);
        gb.write(0xff54, 0x0f);
        gb.write(0xff4f, 1);
        return gb;
    }

    test('general VRAM DMA clocks each byte and stalls the CPU at ' + speed + 'x', t => {
        const gb = dmaMachine();
        gb.write(0xff40, 0);
        gb.write(0xff04, 0);
        gb.write(0xff05, 0);
        gb.write(0xff07, 5); // TIMA ticks every 16 CPU T-cycles.
        const start = gb.cpu.cycleCount;
        const dots = gb.frameDots;
        const writes = [];
        const write = gb.writeDma.bind(gb);
        t.mock.method(gb, 'writeDma', (addr, value) => {
            writes.push(gb.cpu.cycleCount - start);
            write(addr, value);
        });

        gb.cpu.write(0xff55, 1); // Bus write followed by two blocks.
        assert.equal(gb.read(0xff55), 0xff);
        for (let reg = 0xff51; reg <= 0xff54; reg++) assert.equal(gb.read(reg), 0xff);
        const elapsed = 4 + 4 + 64 * speed;
        assert.equal(gb.cpu.cycleCount - start, elapsed);
        assert.equal(gb.frameDots - dots, elapsed / speed);
        assert.equal(gb.read(0xff05), Math.floor(elapsed / 16));
        assert.equal(writes.length, 32);
        for (let i = 1; i < writes.length; i++) assert.equal(writes[i] - writes[i - 1], 2 * speed);
        assert.deepEqual(gb.videoRam.slice(0x2000, 0x2020), gb.workRam.slice(0, 32));
        assert.equal(gb.videoRam[0], 0);
    });

    test('HBlank DMA copies one block per visible HBlank and preserves remaining length on cancel at ' + speed + 'x', () => {
        const gb = dmaMachine();
        const until = predicate => {
            const limit = gb.cpu.cycleCount + 2 * 70224 * speed;
            while (!predicate() && gb.cpu.cycleCount < limit) gb.cpu.advanceCycles(4);
            assert.ok(predicate());
        };

        until(() => gb.ppu.mode === 3);
        gb.write(0xff55, 0x82); // Three blocks.
        gb.cpu.halted = true;
        until(() => gb.ppu.mode === 0);
        assert.equal(gb.read(0xff55), 2);
        assert.equal(gb.videoRam[0x2000], 0);
        gb.cpu.halted = false;
        const start = gb.cpu.cycleCount;
        const lcdCycle = gb.ppu.cycle;
        const line = gb.ppu.scanline;
        gb.cpu.advanceCycles(4);
        const elapsed = 4 + 4 + 32 * speed;
        assert.equal(gb.cpu.cycleCount - start, elapsed);
        assert.equal(gb.ppu.cycle - lcdCycle, elapsed / speed);
        assert.equal(gb.read(0xff55), 1);
        gb.cpu.advanceCycles(4);
        assert.equal(gb.read(0xff55), 1);
        until(() => gb.read(0xff55) === 0);
        assert.equal(gb.ppu.scanline, line + 1);
        gb.write(0xff55, 0x47); // Lower bits of the cancellation write are ignored.
        assert.equal(gb.read(0xff55), 0x80);
        until(() => gb.ppu.scanline === line + 2 && gb.ppu.mode === 0);
        assert.deepEqual(gb.videoRam.slice(0x2000, 0x2020), gb.workRam.slice(0, 32));
        assert.equal(gb.videoRam[0x2020], 0);
    });
}

test('two machines run independently with no host and return the PPU frame and optional audio', () => {
    let samples = 0;
    const audio = { sampleRate: 48000, clear() { samples = 0; }, write() { samples++; } };
    const first = new Gameboy({ audio });
    const other = new Gameboy();
    assert.throws(() => first.runFrame(), /cartridge/);
    const rom = cartridge('PAIR');
    assert.ok(first.loadRom(rom.buffer));
    assert.ok(other.loadRom(rom));
    first.setButtons(Button.start);
    const frame = first.runFrame();
    assert.ok(frame instanceof Uint16Array);
    assert.equal(frame, first.ppu.getDisplayBuffer());
    assert.equal(frame.length, 160 * 144);
    assert.equal(samples, Math.floor((70224 + first.frameDots) * 48000 / 4194304));
    assert.equal(other.frameCount, 0);
    assert.equal(other.buttons, 0);
    other.setButtons(Button.start);
    assert.notEqual(other.runFrame(), frame);
    assert.deepEqual(first.getState(), other.getState());
    first.powerOn();
    assert.equal(samples, 0);
    assert.equal(other.frameCount, 1);
});

test('automatic boot ROM selection follows the current model after a cartridge swap', () => {
    const gb = new Gameboy();
    gb.enableBootRom();
    for (const cgb of [false, true, false]) {
        const rom = cartridge('STARTUP', 0, cgb);
        rom.fill(0x42, 0x200, 0x900);
        assert.ok(gb.loadRom(rom));
        assert.equal(gb.cpu.pc, 0);
        assert.equal(gb.read(0x100), rom[0x100]);
        assert.equal(gb.read(0x200) !== 0x42, cgb);
        gb.write(0xff50, 1);
        assert.equal(gb.read(0x200), 0x42);
    }
});

test('DMG boot bypass leaves the same tiles and map as the boot program, including after reset', () => {
    const rom = cartridge();
    for (let i = 0x104; i < 0x134; i++) rom[i] = (i * 73) & 255;
    const boot = new Gameboy();
    boot.enableBootRom();
    assert.ok(boot.loadRom(rom));
    // The bootstrap finishes writing VRAM before its first LCD enable.
    for (let i = 0; !boot.ppu.lcdEnabled && i < 50000; i++) boot.cpu.step();
    assert.ok(boot.ppu.lcdEnabled);
    const gb = new Gameboy();
    assert.ok(gb.loadRom(rom));
    assert.deepEqual(gb.videoRam, boot.videoRam);
    gb.videoRam.fill(0xff);
    gb.powerOn();
    assert.deepEqual(gb.videoRam, boot.videoRam);
});

function dmgLine(control = 0x91) {
    const gb = new Gameboy();
    assert.ok(gb.loadRom(cartridge()));
    gb.videoRam.fill(0);
    gb.write(0xff40, control);
    gb.write(0xff47, 0xe4);
    gb.ppu.exec(4); // Finish post-boot line 153.
    return gb;
}

test('DMG palette writes mix on one dot without recoloring a pixel during a fetch stall', () => {
    const gb = dmgLine(0x93);
    gb.spriteRam.set([16, 16, 1, 0]); // Fetch at x=8.
    gb.write(0xff47, 1);
    gb.ppu.exec(96);
    gb.cpu.write(0xff47, 2);
    assert.equal(gb.ppu.cycle, 100);
    assert.equal(gb.cpu.cycleCount, 4);
    const pixels = gb.ppu.getOutputBuffer();
    assert.deepEqual([...pixels.slice(0, 4)], [0x56b5, 0x56b5, 0, 0x294a]);
    gb.ppu.exec(4);
    gb.cpu.write(0xff47, 1);
    assert.equal(gb.ppu.drawnPixels, 8);
    assert.equal(pixels[7], 0x294a);
    gb.ppu.exec(8);
    assert.equal(pixels[8], 0x56b5);
});

test('DMG samples scroll Y and tile addressing independently for each plane', () => {
    const gb = dmgLine();
    gb.videoRam[0] = 0xc0; // Low plane of unsigned tile zero, row zero.
    gb.videoRam[0x1003] = 0x60; // High plane of signed tile zero, row one.
    gb.ppu.exec(92);
    gb.write(0xff42, 1);
    gb.write(0xff40, 0x81);
    gb.ppu.exec(8);
    assert.deepEqual([...gb.ppu.getOutputBuffer().slice(0, 4)], [0x56b5, 0, 0x294a, 0x7fff]);
});

test('same-X sprites retain OAM priority and a hidden background yields to lower-priority OBJ', () => {
    const gb = dmgLine(0x92);
    gb.spriteRam.set([16, 8, 1, 0x80, 16, 8, 2, 0]);
    gb.videoRam[0] = 0xff;
    gb.videoRam[16] = 0x80;
    gb.videoRam[33] = 0xc0;
    gb.write(0xff48, 0xe4);
    gb.write(0xff47, 0xff);
    gb.ppu.exec(272);
    assert.equal(gb.ppu.mode, 3);
    gb.ppu.exec(1); // Base 256 + 11 for the first sprite + 6 for the second.
    assert.equal(gb.ppu.mode, 0);
    assert.deepEqual([...gb.ppu.getOutputBuffer().slice(0, 3)], [0x56b5, 0x294a, 0x7fff]);
});

test('batched LCD steps agree with single dots across window, OBJ, access and interrupt boundaries', () => {
    const machines = [dmgLine(0xf3), dmgLine(0xf3)];
    const [batched, single] = machines;
    for (const gb of machines) {
        gb.write(0xff41, 0x78);
        gb.write(0xff0f, 0);
        for (let i = 0; i < gb.videoRam.length; i++) gb.videoRam[i] = i * 19;
        for (let i = 0; i < 12; i++) gb.spriteRam.set([16, i * 14, i, i << 4], i * 4);
    }
    for (let line = 0; line < 10; line++) {
        for (const gb of machines) {
            gb.write(0xff43, line);
            gb.write(0xff4b, line * 9);
        }
        for (let dot = 0; dot < 456;) {
            const count = Math.min(456 - dot, 1 + (dot + line) % 7);
            batched.ppu.exec(count);
            for (let i = 0; i < count; i++) single.ppu.exec();
            dot += count;
            for (const key of ['cycle', 'ly', 'mode', 'drawnPixels', 'vramReadBlocked', 'oamWriteBlocked']) {
                assert.equal(batched.ppu[key], single.ppu[key], key);
            }
            assert.equal(batched.interruptFlags, single.interruptFlags);
            for (const gb of machines) gb.write(0xff0f, 0);
        }
    }
    assert.deepEqual(batched.ppu.getOutputBuffer(), single.ppu.getOutputBuffer());
});

test('the host presents every RGB555 color as opaque RGBA using one reusable image', () => {
    const { browser, frames } = makeBrowser();
    assert.ok(browser.machine.loadRom(cartridge()));
    const frame = new Uint16Array(160 * 144);
    browser.machine.runFrame = () => frame;
    for (const offset of [0, frame.length]) {
        for (let i = 0; i < frame.length; i++) frame[i] = (i + offset) & 0x7fff;
        browser.start();
        browser.stop();
        const { data } = frames.at(-1);
        for (let i = 0; i < frame.length; i++) {
            for (let channel = 0; channel < 3; channel++) {
                const value = (frame[i] >>> (channel * 5)) & 31;
                assert.equal(data[i * 4 + channel], (value << 3) | (value >>> 2));
            }
            assert.equal(data[i * 4 + 3], 255);
        }
    }
    assert.equal(frames[0], frames[1]);
});

test('page hide saves only changed SRAM and can restore the largest supported save', () => {
    const { browser, host } = makeBrowser();
    const rom = cartridge('BIG', 0x1b);
    rom[0x149] = 4; // MBC5, 16 banks
    const saves = new Map();
    let writes = 0;
    host.localStorage.setItem = (key, value) => {
        writes++;
        saves.set(key, value);
    };
    host.localStorage.getItem = key => saves.get(key);
    assert.ok(browser.loadRom(rom));
    const gb = browser.machine;
    gb.write(0, 0x0a);
    gb.write(0x4000, 15);
    gb.write(0xbfff, 0xa6);
    host.dispatchEvent(new Event('pagehide'));
    host.dispatchEvent(new Event('beforeunload'));
    assert.equal(writes, 1);
    const bytes = Buffer.from(saves.get('gb_sram_BIG'), 'base64');
    assert.equal(bytes.length, 128 * 1024);
    assert.equal(bytes.at(-1), 0xa6);
    assert.ok(browser.loadRom(rom));
    assert.deepEqual(gb.cartRam, new Uint8Array(bytes));
    browser.stop();
});

test('an unreadable save survives a later write attempt and the machine stays playable', () => {
    const { browser, host, pending } = makeBrowser();
    let writes = 0;
    host.localStorage.getItem = () => { throw new Error('blocked storage'); };
    host.localStorage.setItem = () => { writes++; };
    assert.ok(browser.loadRom(cartridge('BLOCKED', 3)));
    const gb = browser.machine;
    gb.write(0, 0x0a);
    gb.write(0xa001, 0xa5);
    assert.equal(browser.loadRom(cartridge('REPLACE')), false);
    assert.equal(writes, 0);
    assert.equal(gb.read(0xa001), 0xa5);
    assert.equal(pending.size, 1);
    browser.stop();
});

test('palette changes immediately while paused, preserving raw pixels and CGB colors', () => {
    const { browser, frames } = makeBrowser();
    const raw = new Uint16Array(160 * 144);
    raw.set([0, 0x294a, 0x56b5, 0x7fff, 0x1f, 0x3e0, 0x7c00]);
    const original = raw.slice();
    browser.machine.runFrame = () => raw;
    assert.ok(browser.loadRom(cartridge()));
    browser.togglePause();
    const pixels = () => frames.at(-1).data.slice(0, 28);
    const native = pixels();
    browser.machine.ppu.displayShades.set([3, 2, 1, 0]);
    browser.setDisplay('olive');
    const olive = pixels();
    for (let i = 0; i < 16; i += 4) {
        assert.ok(olive[i + 1] > olive[i + 2]);
        assert.equal(olive[i + 3], 255);
        if (i) assert.ok(olive[i] > olive[i - 4]);
    }
    assert.equal(browser.paused, true);
    browser.setDisplay('color');
    assert.deepEqual(pixels(), native);
    browser.setDisplay('olive');
    assert.ok(browser.loadRom(cartridge('COLOR', 0, true)));
    browser.setDisplay('olive');
    assert.equal(browser.displayMode, 'color');
    assert.deepEqual(pixels(), native);
    assert.deepEqual(raw, original);
    browser.stop();
});

test('CGB hardware runs legacy, dual-mode and Color-only cartridges with different register access', () => {
    const gb = new Gameboy({ hardware: 'cgb' });
    for (const flag of [0, 0x80, 0xc0, 0]) {
        const rom = cartridge();
        rom[0x143] = flag;
        assert.ok(gb.loadRom(rom));
        assert.equal(gb.model, GameboyModel.GameboyColor);
        assert.equal(gb.cpu.a, 0x11);
        assert.equal(gb.cpu.e, flag ? 0x56 : 8);
        assert.equal(gb.read(0xff04), flag ? 0x1e : 0x26);
        assert.equal(gb.isCgb(), !!flag);
        assert.equal(gb.header.isCgbExclusive(), flag === 0xc0);
        assert.equal(gb.videoRam.length, 16384);
        assert.equal(gb.workRam.length, 32768);
        gb.write(0xff70, 3);
        gb.write(0xff4f, 1);
        gb.write(0xff4d, 1);
        assert.equal(gb.wramBank, flag ? 3 : 1);
        assert.equal(gb.vramBank, flag ? 1 : 0);
        assert.equal(gb.handleStop(), !!flag);
        assert.equal(gb.ppu.displayShades === null, !!flag);
    }
    const original = new Gameboy();
    assert.ok(original.loadRom(cartridge()));
    assert.equal(original.model, GameboyModel.Gameboy);
    assert.equal(original.cpu.a, 1);
    assert.equal(original.ppu.displayShades, null);
});

test('automatic palette checks both licensee formats, all 16 title bytes and the fourth-letter tie breaker', () => {
    const rom = cartridge('');
    const fallback = compatibilityBoot(rom);
    assert.deepEqual([...fallback.colors.slice(0, 4)], [0x7fff, 0x1bef, 0x6180, 0]);
    rom[0x137] = 0x45; // E, first match for checksum $46
    rom[0x143] = 1;
    assert.deepEqual(compatibilityBoot(rom), fallback);
    rom[0x14b] = 1;
    const first = compatibilityBoot(rom);
    assert.equal(first.checksum, 0x46);
    assert.notDeepEqual(first.colors, fallback.colors);
    rom[0x14b] = 0x33;
    rom[0x144] = 0x30;
    assert.deepEqual(compatibilityBoot(rom), fallback);
    rom[0x145] = 0x31;
    assert.deepEqual(compatibilityBoot(rom), first);
    rom[0x137] = 0x52; // R, second match for the same checksum
    rom[0x134] = 0xf3;
    const second = compatibilityBoot(rom);
    assert.equal(second.checksum, first.checksum);
    assert.notDeepEqual(second.colors, first.colors);
    assert.notDeepEqual(second.colors, fallback.colors);
    rom[0x137] = 0x51;
    rom[0x134]++;
    assert.deepEqual(compatibilityBoot(rom).colors, fallback.colors);
});

test('CGB shortcut matches the bundled bootstrap for default, mapped and special tilemap cartridges', () => {
    for (const sum of [0, 0xdb, 0x43, 0x58]) {
        const rom = cartridge('');
        rom[0x14b] = 1;
        rom[0x134] = sum;
        const boot = new Gameboy({ hardware: 'cgb' });
        boot.enableBootRom();
        assert.ok(boot.loadRom(rom));
        for (let i = 0; boot.bootRomEnabled && i < 200000; i++) boot.cpu.step();
        assert.equal(boot.bootRomEnabled, false);
        const fast = new Gameboy({ hardware: 'cgb' });
        assert.ok(fast.loadRom(rom));
        for (const r of ['a', 'b', 'c', 'd', 'e', 'f', 'h', 'l', 'sp', 'pc']) assert.equal(fast.cpu[r], boot.cpu[r], r);
        assert.deepEqual(fast.videoRam.slice(0, 8192), boot.videoRam.slice(0, 8192));
        assert.deepEqual(fast.ppu.cgbBgPalettes.slice(0, 4), boot.ppu.cgbBgPalettes.slice(0, 4));
        assert.deepEqual(fast.ppu.cgbObjPalettes.slice(0, 8), boot.ppu.cgbObjPalettes.slice(0, 8));
    }
});

test('the displayed frame keeps separate BGP, OBP0 and OBP1 indices across palette changes', () => {
    const { browser, frames, pending } = makeBrowser();
    assert.ok(browser.loadRom(cartridge()));
    browser.togglePause();
    const { ppu } = browser.machine;
    ppu.scanline = 0;
    ppu.bgEnabled = ppu.spritesEnabled = true;
    ppu.objPalette0 = ppu.objPalette1 = ppu.bgPalette = 0xe4;
    const sprite = ppu.oamFifo.content[ppu.oamFifo.position];
    for (let x = 0; x < 3; x++) {
        ppu.drawnPixels = x;
        sprite.color = x ? 1 : 0;
        sprite.attributes = x === 2 ? 0x10 : 0;
        ppu.outputPixel(1);
    }
    ppu.sendFrame();
    const frame = ppu.getDisplayBuffer();
    const snapshot = frame.slice();
    const indices = ppu.displayShades;
    assert.deepEqual([...indices.slice(0, 3)], [1, 5, 9]);
    browser.display.present(frame, indices);
    const pixels = () => [...frames.at(-1).data.slice(0, 12)];
    const original = pixels();
    assert.deepEqual(original, [123, 255, 49, 255, 255, 132, 132, 255, 255, 132, 132, 255]);
    const unique = new Set();
    for (let preset = 1; preset <= 12; preset++) {
        browser.setDisplay('color', preset);
        unique.add(manualPalette(preset - 1).join());
        if (preset === 2) assert.deepEqual(pixels(), [99, 165, 255, 255, 255, 132, 132, 255, 123, 255, 49, 255]);
    }
    assert.equal(unique.size, 12);
    browser.setDisplay('gray');
    assert.deepEqual(pixels(), [173, 173, 173, 255, 173, 173, 173, 255, 173, 173, 173, 255]);
    browser.setDisplay('color', 0);
    assert.deepEqual(pixels(), original);
    assert.deepEqual(frame, snapshot);
    assert.equal(pending.size, 0);
    assert.ok(browser.paused);
});

test('palette preferences are isolated by ROM content, survive reloads and tolerate storage errors', () => {
    const { browser, host } = makeBrowser();
    const first = cartridge('SAME');
    browser.setDisplay('color', 3);
    const other = first.slice();
    other[0x4000]++;
    assert.ok(browser.loadRom(first));
    assert.ok(browser.loadRom(first));
    assert.equal(browser.paletteIndex, 3);
    browser.setDisplay('color', 6);
    browser.setDisplay('olive');
    browser.reset();
    assert.equal(browser.displayMode, 'olive');
    assert.equal(browser.loadRom(new Uint8Array(2)), false);
    assert.equal(browser.paletteIndex, 6);
    assert.ok(browser.loadRom(other));
    assert.equal(browser.displayMode, 'color');
    assert.equal(browser.paletteIndex, 0);
    assert.ok(browser.loadRom(first.slice()));
    assert.equal(browser.displayMode, 'olive');
    assert.equal(browser.paletteIndex, 6);
    host.localStorage.getItem = () => '{"mode":"olive","preset":99}';
    assert.ok(browser.loadRom(other));
    assert.equal(browser.displayMode, 'color');
    assert.equal(browser.paletteIndex, 0);
    Object.defineProperty(host, 'localStorage', { get() { throw Error('blocked'); } });
    assert.ok(browser.loadRom(first));
    browser.setDisplay('gray');
    assert.equal(browser.displayMode, 'gray');
    browser.stop();
});

test('only CGB serial acknowledgement overlaps a completion in the vector fetch', () => {
    for (const cgb of [false, true]) {
        for (const remaining of [0, 4, 8]) {
            const gb = new Gameboy();
            assert.ok(gb.loadRom(cartridge('OVERLAP', 0, cgb)));
            gb.write(0xff04, 0);
            gb.write(0xff02, 0x81);
            gb.cpu.advanceCycles(4096 - 20 - remaining);
            gb.write(0xffff, 8);
            gb.write(0xff0f, 8);
            gb.cpu.ime = true;
            gb.cpu.step();
            assert.equal(gb.cpu.pc, 0x58);
            gb.cpu.advanceCycles(8);
            assert.equal(gb.read(0xff01), 0xff);
            assert.equal(gb.read(0xff02) & 0x80, 0);
            assert.equal(gb.read(0xff0f) & 8, remaining > (cgb ? 4 : 0) ? 8 : 0);
            gb.write(0xff0f, 0);
            gb.write(0xff02, 0x81);
            gb.cpu.advanceCycles(4096);
            assert.equal(gb.read(0xff0f) & 8, 8);
        }
    }
});
