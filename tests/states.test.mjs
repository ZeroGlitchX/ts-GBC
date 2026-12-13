import assert from 'node:assert/strict';
import test from 'node:test';
import { Gameboy, Button } from '../dist/gameboy.js';
import { BrowserBattery } from '../dist/browser.js';
import { hashBytes } from '../dist/saveState.js';
import { makeBrowser, storage } from './browser.mjs';

function cartridge(flag = 0, type = 3) {
    const bytes = new Uint8Array(0x10000);
    bytes.set([0xc3, 0x50, 0x01], 0x100);
    bytes.set(new TextEncoder().encode('REPLAY'), 0x134);
    bytes[0x143] = flag;
    bytes[0x147] = type;
    bytes[0x148] = 1;
    bytes[0x149] = 3;
    // Animate the scroll register with a byte of work RAM.
    bytes.set([0x21, 0x00, 0xc0, 0x34, 0x7e, 0xe0, 0x43, 0x18, 0xfa], 0x150);
    return bytes;
}

for (const [name, flag, hardware] of [
    ['DMG', 0, 'auto'], ['compatibility', 0, 'cgb'], ['dual mode', 0x80, 'cgb'], ['Color only', 0xc0, 'cgb']
]) {
    test(name + ' replays a mid-scanline state with identical pixels, sound and banking', () => {
        const samples = [];
        const audio = { sampleRate: 48000, clear() { samples.length = 0; }, write(l, r) { samples.push(l, r); } };
        const gb = new Gameboy({ hardware, audio });
        const rom = cartridge(flag);
        assert.ok(gb.loadRom(rom));
        gb.write(0, 10);
        gb.write(0x2000, 2);
        gb.write(0x6000, 1);
        gb.write(0x4000, 1);
        gb.write(0xa042, 0xbe);
        gb.write(0xff12, 0xf3);
        gb.write(0xff14, 0x81);
        gb.write(0xff1a, 0x80);
        gb.write(0xff1c, 0x20);
        gb.write(0xff1e, 0x82);
        gb.write(0xff21, 0xb5);
        gb.write(0xff22, 0x43);
        gb.write(0xff23, 0x80);
        if (flag) {
            gb.write(0xff70, 6);
            gb.write(0xff4f, 1);
            gb.write(0xff68, 0xa3);
            gb.write(0xff69, 0x55);
            gb.write(0xff4d, 1);
            assert.ok(gb.handleStop());
        }
        gb.videoRam.set([0x55, 0xaa, 0x81, 0x42]);
        gb.runFrame();
        for (let n = 0; n < 20000 && !(gb.ppu.mode === 3 && gb.ppu.drawnPixels >= 30); n++) gb.cpu.step();
        assert.equal(gb.ppu.mode, 3);
        const before = gb.saveState();
        const replay = () => {
            samples.length = 0;
            const pixels = [gb.runFrame().slice(), gb.runFrame().slice()];
            return { pixels, samples: samples.slice(), end: gb.saveState() };
        };
        const expected = replay();
        assert.ok(expected.samples.some(v => v !== 0));
        gb.powerOn();
        gb.videoRam.fill(0);
        gb.cartRam.fill(0);
        gb.loadState(before);
        assert.equal(gb.read(0xa042), 0xbe);
        assert.equal(samples.length, 0);
        const actual = replay();
        assert.deepEqual(actual.pixels, expected.pixels);
        assert.deepEqual(actual.samples, expected.samples);
        assert.deepEqual(actual.end, expected.end);
        gb.setButtons(Button.a);
        gb.loadState(before);
        assert.equal(gb.buttons, Button.a); // The checkpoint cannot press or release a physical button.
    });
}

test('timer reload, serial edges, OAM and HBlank DMA continue in the same phase', () => {
    const gb = new Gameboy();
    gb.loadRom(cartridge(0xc0));
    gb.workRam.fill(0xa5);
    gb.write(0xff51, 0xc0);
    gb.write(0xff55, 0x83);
    gb.write(0xff01, 0x80);
    gb.write(0xff02, 0x83);
    gb.write(0xff04, 0);
    gb.write(0xff06, 0x77);
    gb.write(0xff05, 0xff);
    gb.write(0xff07, 5);
    gb.write(0xff46, 0xc0);
    gb.execHardware(18);
    const before = gb.saveState();
    function finish() {
        gb.execHardware(2);
        assert.equal(gb.read(0xff05), 0x77);
        for (let i = 0; i < 1800; i++) gb.execHardware(4);
        assert.equal(gb.spriteRam[159], 0xa5);
        assert.equal(gb.videoRam[63], 0xa5);
        return gb.saveState();
    }
    const after = finish();
    gb.loadState(before);
    assert.deepEqual(finish(), after);
});

test('invalid, truncated, incompatible and wrong-cartridge states leave the machine untouched', () => {
    const gb = new Gameboy();
    assert.throws(() => gb.saveState(), /cartridge/);
    const rom = cartridge();
    gb.loadRom(rom);
    const original = gb.saveState();
    const wrongVersion = original.slice();
    wrongVersion[0]++;
    const damaged = original.slice();
    damaged[damaged.length - 1] ^= 1;
    const invalid = original.slice();
    new DataView(invalid.buffer).setFloat64(8 + gb.stateId.length, NaN, true);
    new DataView(invalid.buffer).setUint32(4, hashBytes(invalid.subarray(8)), true);
    for (const bad of [wrongVersion, damaged, invalid, original.slice(0, 2), original.slice(0, -1)]) {
        assert.throws(() => gb.loadState(bad));
        assert.deepEqual(gb.saveState(), original);
    }
    const other = new Gameboy({ hardware: 'cgb' });
    other.loadRom(rom);
    assert.throws(() => other.loadState(original), /another cartridge or model/);
    rom[0x200] = 1;
    gb.loadRom(rom);
    const second = gb.saveState();
    assert.throws(() => gb.loadState(original), /another cartridge or model/);
    assert.deepEqual(gb.saveState(), second);
});

test('restoring cartridge RAM protects newer in-game progress even across pagehide', () => {
    const { browser, host } = makeBrowser();
    browser.loadRom(cartridge());
    const gb = browser.machine;
    gb.write(0, 10);
    gb.write(0xa000, 1);
    const saved = gb.saveState();
    gb.write(0xa000, 2);
    const oldStore = host.localStorage;
    host.localStorage = { ...oldStore, setItem() { throw new Error('full'); } };
    assert.throws(() => gb.loadState(saved), /save the current cartridge/);
    assert.equal(gb.read(0xa000), 2);
    assert.ok(gb.cartRamDirty);
    host.localStorage = oldStore;
    gb.loadState(saved);
    assert.equal(gb.read(0xa000), 1);
    host.dispatchEvent(new Event('pagehide'));
    const persisted = () => atob(oldStore.getItem('gb_sram_REPLAY')).charCodeAt(0);
    assert.equal(persisted(), 2);
    gb.write(0xa000, 3);
    host.dispatchEvent(new Event('pagehide'));
    assert.equal(persisted(), 3);
});

test('MBC3 restores the latched view and resumes live time from the saved fraction', () => {
    let clock = 0;
    const saves = storage();
    const gb = new Gameboy({ now: () => clock, battery: new BrowserBattery(() => saves) });
    gb.loadRom(cartridge(0x80, 0x10));
    gb.write(0, 10);
    gb.write(0x4000, 8);
    gb.write(0xa000, 12);
    gb.write(0x6000, 1);
    clock += 1750;
    const state = gb.saveState();
    clock += 60000;
    gb.write(0xa000, 51);
    gb.loadState(state);
    assert.equal(gb.read(0xa000), 12);
    gb.write(0x6000, 1);
    assert.equal(gb.read(0xa000), 12);
    clock += 250;
    gb.write(0x6000, 0);
    gb.write(0x6000, 1);
    assert.equal(gb.read(0xa000), 14);
    gb.saveBattery();
    assert.equal(JSON.parse(saves.getItem('gb_rtc_REPLAY')).registers[0], 51);
});

test('quick saves survive reset, redraw while paused, keep one timer and need no storage', async () => {
    const { browser, host, pending, frames } = makeBrowser();
    browser.loadRom(cartridge());
    assert.equal(pending.size, 1);
    await assert.rejects(browser.loadState(), /No quick save/);
    await assert.rejects(browser.loadState(10), /Invalid state slot/);
    await browser.saveState();
    const count = browser.machine.frameCount;
    browser.reset();
    browser.togglePause();
    const rendered = frames.length;
    await browser.loadState();
    assert.equal(frames.length, rendered + 1);
    assert.equal(browser.machine.frameCount, count);
    assert.ok(browser.paused);
    assert.equal(pending.size, 0);
    browser.togglePause();
    await browser.loadState();
    assert.equal(pending.size, 1);
    assert.equal(browser.machine.frameCount, count);
    Object.defineProperty(host, 'indexedDB', { get() { throw new Error('blocked'); } });
    await assert.rejects(browser.saveState(1), /browser storage/);
    await assert.rejects(browser.loadState(1), /storage unavailable/);
    await browser.loadState();
    browser.loadRom(cartridge(0xc0));
    await assert.rejects(browser.loadState(), /No quick save/);
});

test('numbered slots wait for commit and discard late results after reset or cartridge replacement', async () => {
    const { browser, host, pending } = makeBrowser();
    const slots = new Map();
    let complete;
    // Finish the transaction explicitly, including after a different ROM has booted.
    host.indexedDB = {
        open() {
            const request = { result: {
                close() {},
                transaction() {
                    const tx = { objectStore: () => ({
                        put(data, key) {
                            complete = () => { slots.set(key, data); tx.oncomplete(); };
                            return { result: key };
                        },
                        get(key) {
                            complete = () => tx.oncomplete();
                            return { result: slots.get(key) };
                        }
                    }) };
                    return tx;
                }
            } };
            queueMicrotask(() => request.onsuccess());
            return request;
        }
    };
    const finish = async promise => {
        await Promise.resolve();
        complete();
        return promise;
    };
    const first = cartridge();
    browser.loadRom(first);
    browser.machine.highRam[1] = 42;
    const save = browser.saveState(3);
    assert.equal(slots.size, 0);
    await finish(save);
    assert.equal(slots.size, 1);
    browser.machine.highRam[1] = 9;
    const stale = browser.loadState(3);
    browser.reset();
    assert.equal(await finish(stale), false);
    assert.equal(browser.machine.highRam[1], 9);
    const other = first.slice();
    other[0x200] = 1;
    const replaced = browser.loadState(3);
    browser.loadRom(other);
    assert.equal(await finish(replaced), false);
    await assert.rejects(finish(browser.loadState(3)), /empty/);
    browser.loadRom(first);
    assert.equal(await finish(browser.loadState(3)), true);
    assert.equal(browser.machine.highRam[1], 42);
    assert.equal(pending.size, 1);
});
