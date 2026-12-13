import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { Button, CLOCK_SPEED_NORMAL, Gameboy } from '../dist/gameboy.js';

const fixtures = JSON.parse(await readFile(new URL('./diagnostics.json', import.meta.url)));
const blarggRevision = 'c240dd7d700e5c0b00a7bbba52b53e4ee67b5f15';
const cache = '.cache/hardware';
const sha256 = data => createHash('sha256').update(data).digest('hex');

// SHA-256 over 160 × 144 RGB triplets, decoded from the authors' reference PNGs.
const screens = {
    'dmg-acid2.gb': {
        release: 'https://github.com/mattcurrie/dmg-acid2/releases/download/v1.0',
        model: 'DMG',
        rgb: '2ba8286c29ae381838c71a88614302ce05f2b26102d1ed8dc51e25f83fcccc67'
    },
    'cgb-acid2.gbc': {
        release: 'https://github.com/mattcurrie/cgb-acid2/releases/download/v1.1',
        model: 'CGB',
        rgb: 'df86492849e620d0cd2d421013795997d083ddc2a1ef216b44bf6b9b2f603803'
    }
};

async function loadFixture(name, hash, base = screens[name]?.release ?? ('https://raw.githubusercontent.com/retrio/gb-test-roms/' + blarggRevision)) {
    const path = join(cache, name);
    try {
        const bytes = await readFile(path);
        assert.equal(sha256(bytes), hash, 'Unexpected checksum in ' + path);
        return bytes;
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
    }
    const url = base + '/' + name.split('/').map(encodeURIComponent).join('/');
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('Download failed (' + response.status + '): ' + url);
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(sha256(bytes), hash, 'Unexpected checksum for ' + url);
    await mkdir(dirname(path), { recursive: true });
    const temporary = path + '.' + randomUUID();
    await writeFile(temporary, bytes);
    await rename(temporary, path);
    return bytes;
}

function loadMachine(bytes, model, clock) {
    const machine = new Gameboy({ now: clock && (() => clock(machine)) });
    assert.ok(machine.loadRom(bytes), machine.lastLoadError);
    assert.equal(machine.isCgb(), model === 'CGB');
    assert.equal(machine.bootRomEnabled, false);
    return machine;
}

// Compare the PPU's completed RGB555 frame directly, without a canvas.
const dmgGrays = new Map([[0, 0], [10, 85], [21, 170], [31, 255]]);
function screenHash(machine, model) {
    const frame = machine.ppu.getDisplayBuffer();
    assert.equal(frame.length, 160 * 144);
    const rgb = Buffer.alloc(frame.length * 3);
    for (let i = 0; i < frame.length; i++) {
        const color = frame[i];
        if (model === 'DMG') {
            const gray = color & 31;
            assert.ok(dmgGrays.has(gray) && color === gray * 0x421);
            rgb.fill(dmgGrays.get(gray), i * 3, i * 3 + 3);
        } else {
            for (let channel = 0; channel < 3; channel++) {
                const component = (color >> (channel * 5)) & 31;
                rgb[i * 3 + channel] = (component << 3) | (component >> 2);
            }
        }
    }
    return sha256(rgb);
}

function checkScreen(machine, reference) {
    for (let frame = 1; frame <= 120; frame++) {
        machine.runFrame();
        if (frame !== 60 && frame !== 120) continue;
        assert.equal(screenHash(machine, reference.model), reference.rgb, 'Reference image mismatch at frame ' + frame);
    }
    return 'reference frames 60 and 120';
}

function checkSerial(machine) {
    let serial = '';
    const writeIO = machine.writeIO.bind(machine);
    machine.writeIO = (addr, value) => {
        if ((addr & 0x7f) === 2 && value === 0x81) serial += String.fromCharCode(machine.read(0xff01));
        writeIO(addr, value);
    };
    for (let frame = 1; frame <= 4000; frame++) {
        machine.runFrame();
        const result = /^(Passed|Failed[^\n]*)\n/m.exec(serial);
        if (!result) continue;
        if (result[1] === 'Passed') return frame + ' frames';
        throw new Error(serial.trim());
    }
    throw new Error('No terminal result in 4000 frames. Serial output: ' + serial.trim());
}

// Count only matches to the upstream result as passes. New failures, timeouts
// and fixture errors always fail the run. --strict also fails on tracked gaps.
let passed = 0, failed = 0, gaps = 0;
function report(model, name, match, detail = '', knownGap = false) {
    if (match) {
        passed++;
        console.info('PASS', model, name, detail);
    } else if (knownGap) {
        gaps++;
        console.info('GAP', model, name, detail);
    } else {
        failed++;
        process.exitCode = 1;
        console.error('FAIL', model, name, detail);
    }
}

console.info('Blargg ' + blarggRevision + ' / DMG Acid2 v1.0 / CGB Acid2 v1.1 / boot ROM bypass');
for (const [name, hash] of Object.entries(fixtures.roms)) {
    try {
        const bytes = await loadFixture(name, hash);
        const model = screens[name]?.model ?? 'CGB';
        const machine = loadMachine(bytes, model);
        const result = screens[name] ? checkScreen(machine, screens[name]) : checkSerial(machine);
        report(model, name, true, result);
    } catch (error) {
        failed++;
        console.error('FAIL', name, error);
        process.exitCode = 1;
    }
}

// Mooneye and SameSuite report success at LD B,B with Fibonacci numbers in B,C,D,E,H,L.
// Observe the fetched opcode so the test uses the normal CPU and bus timing.
function checkFibonacci(machine) {
    const cpu = machine.cpu;
    const fetch = cpu.readOpCode.bind(cpu);
    let terminal;
    cpu.readOpCode = () => {
        const opcode = fetch();
        if (opcode === 0x40) {
            const registers = [cpu.b, cpu.c, cpu.d, cpu.e, cpu.h, cpu.l];
            if (registers.every(value => value === 0x42)) terminal = false;
            if (registers.join() === '3,5,8,13,21,34') terminal = true;
        }
        return opcode;
    };
    for (let frame = 1; frame <= 240; frame++) {
        machine.runFrame();
        if (terminal !== undefined) return terminal;
    }
    throw new Error('No register signature in 240 frames');
}

const mooneye = 'mts-20240926-1737-443f6e1';
const archive = mooneye + '.tar.gz';
await loadFixture(archive, 'e5b1ed3d928d879263f5b852e4ba20514550d5bc7559775b140e8df4ab4dd4b3',
    'https://gekkio.fi/files/mooneye-test-suite/' + mooneye);
const run = promisify(execFile);
const acceptance = [
    'timer/div_write', 'timer/rapid_toggle', 'timer/tima_reload',
    'timer/tima_write_reloading', 'timer/tma_write_reloading',
    ...['00', '01', '10', '11'].flatMap(rate => ['timer/tim' + rate, 'timer/tim' + rate + '_div_trigger']),
    'oam_dma/basic', 'oam_dma/reg_read', 'oam_dma/sources-GS', 'oam_dma_start', 'oam_dma_restart', 'oam_dma_timing',
    'intr_timing', 'reti_intr_timing', 'interrupts/ie_push', 'di_timing-GS', 'ei_timing', 'ei_sequence',
    'boot_div-dmgABCmgb', 'serial/boot_sclk_align-dmgABCmgb',
    'ppu/hblank_ly_scx_timing-GS', 'ppu/intr_1_2_timing-GS', 'ppu/intr_2_0_timing',
    'ppu/intr_2_mode0_timing', 'ppu/intr_2_mode0_timing_sprites', 'ppu/intr_2_mode3_timing',
    'ppu/intr_2_oam_ok_timing', 'ppu/lcdon_timing-GS', 'ppu/lcdon_write_timing-GS',
    'ppu/stat_irq_blocking', 'ppu/stat_lyc_onoff', 'ppu/vblank_stat_intr-GS',
    'rapid_di_ei', 'halt_ime0_nointr_timing', 'halt_ime0_ei', 'halt_ime1_timing', 'halt_ime1_timing2-GS'
];
console.info('Mooneye ' + mooneye + ' / DMG / boot ROM bypass');
for (const name of acceptance) {
    try {
        const { stdout: bytes } = await run('tar', ['-xOzf', join(cache, archive), mooneye + '/acceptance/' + name + '.gb'], { encoding: 'buffer' });
        const machine = loadMachine(bytes, 'DMG');
        report('DMG', name, checkFibonacci(machine), '', name === 'ppu/intr_2_mode0_timing_sprites');
    } catch (error) {
        failed++;
        console.error('FAIL', name, error);
        process.exitCode = 1;
    }
}

// The zip pins the ROMs and reference PNGs together. Read selected entries
// without extracting user-supplied paths onto the host filesystem.
const bundle = 'game-boy-test-roms-v7.0.zip';
await loadFixture(bundle, 'b9a9d7a1075aa35a3d07c07c34974048672d8520dca9e07a50178f5860c3832c',
    'https://github.com/c-sp/game-boy-test-roms/releases/download/v7.0');
const zip = join(cache, bundle);
console.info(bundle, '/ boot ROM bypass');

async function checkBundled(path, model, check, clock) {
    try {
        const { stdout: bytes } = await run('unzip', ['-p', zip, path], { encoding: 'buffer' });
        check(loadMachine(bytes, model, clock), bytes);
    } catch (error) {
        failed++;
        console.error('FAIL', path, error);
        process.exitCode = 1;
    }
}

function frames(machine, count) {
    for (let i = 0; i < count; i++) machine.runFrame();
}

// Blargg's individual sound ROMs publish a signature and a status byte
// in cartridge RAM. $80 means running, $00 means all assertions passed.
function checkSound(machine) {
    const ram = machine.cartRam;
    for (let i = 0; i < 1800; i++) {
        machine.runFrame();
        if (ram[1] !== 0xde || ram[2] !== 0xb0 || ram[3] !== 0x61 || ram[0] === 0x80) continue;
        if (ram[0] === 0) return;
        const message = Buffer.from(ram.subarray(4)).toString('ascii').split('\0')[0];
        throw new Error('Sound test failed (' + ram[0] + ') ' + message.trim());
    }
    throw new Error('No sound test result in 1800 frames');
}

const { stdout: paths } = await run('unzip', ['-Z1', zip]);
for (const model of ['DMG', 'CGB']) {
    const folder = 'blargg/' + model.toLowerCase() + '_sound/rom_singles/';
    const tests = paths.split('\n').filter(path => path.startsWith(folder) && path.endsWith('.gb'));
    assert.equal(tests.length, 12);
    for (const path of tests.sort()) {
        await checkBundled(path, model, machine => {
            checkSound(machine);
            report(model, path, true);
        });
    }
}

// Target CGB-E for PCM timing. Earlier CGB revisions and AGB have
// incompatible expectations. Two wave RAM ROMs select DMG in their headers.
const apuTests = paths.split('\n').filter(path => path.startsWith('same-suite/apu/') &&
    path.endsWith('.gb') && !/-(A|cgb0|cgbB|cgb0B|cgb0BC)\.gb$/.test(path));
assert.equal(apuTests.length, 63);
for (const path of apuTests.sort()) {
    const name = path.split('/').at(-1);
    const model = /wave_ram_(dac_on_rw|locked_write)/.test(name) ? 'DMG' : 'CGB';
    await checkBundled(path, model, machine => {
        const match = checkFibonacci(machine);
        // The measured results, including any alignment prefix, fit at $C000–$C09F.
        const signature = sha256(machine.workRam.subarray(0, 160));
        report(model, path, match, '', signature === fixtures.knownApuMismatches[name]);
    });
}

// RTC3Test runs with the normal-speed CPU. Drive a deterministic wall clock
// from elapsed T-cycles and avoid rounding away the sub-second write window.
for (const [index, name] of ['basic-tests', 'range-tests', 'sub-second-writes'].entries()) {
    await checkBundled('rtc3test/rtc3test.gb', 'CGB', machine => {
        const press = button => {
            machine.setButtons(button);
            frames(machine, 3);
            machine.setButtons(0);
            frames(machine, 5);
        };
        frames(machine, 40);
        for (let i = 0; i < index; i++) press(Button.down);
        press(Button.a);
        frames(machine, [840, 540, 1620][index]);
        assert.equal(machine.doubleSpeed, false);
        report('CGB', 'rtc3test/' + name, screenHash(machine, 'CGB') === fixtures.rtc3testCgb[name]);
    }, machine => machine.cpu.cycleCount * 1000 / CLOCK_SPEED_NORMAL);
}

// Compare the completed DMG frame at the author's LD B,B breakpoint.
assert.equal(Object.keys(fixtures.mealybugDmg).length, 24);
for (const [name, reference] of Object.entries(fixtures.mealybugDmg)) {
    await checkBundled('mealybug-tearoom-tests/ppu/' + name + '.gb', 'DMG', machine => {
        const cpu = machine.cpu;
        const fetch = cpu.readOpCode.bind(cpu);
        let done = false;
        cpu.readOpCode = () => {
            const opcode = fetch();
            if (opcode === 0x40) done = true;
            return opcode;
        };
        for (let i = 0; !done && i < 1600000; i++) cpu.step();
        assert.ok(done, 'No Mealybug breakpoint');
        const actual = screenHash(machine, 'DMG');
        report('DMG', 'mealybug/' + name, actual === reference, 'DMG-blob');
    });
}

// Gambatte renders two hex digits at the top left using 16 2bpp tiles
// embedded in these test ROMs. Check the displayed pixels after 15 frames.
function readHexResult(machine, bytes) {
    const frame = machine.ppu.getDisplayBuffer();
    let result = '';
    for (const x of [0, 8]) {
        const glyph = Buffer.alloc(16);
        for (let y = 0; y < 8; y++) {
            for (let bit = 0; bit < 8; bit++) {
                const color = frame[y * 160 + x + bit];
                assert.ok(color === 0 || color === 0x7fff);
                if (color === 0) glyph[y * 2] |= 0x80 >> bit;
            }
            glyph[y * 2 + 1] = glyph[y * 2];
        }
        const digit = bytes.subarray(0x7a00, 0x7b00).indexOf(glyph);
        assert.ok(digit >= 0 && digit % 16 === 0, 'Unrecognized Gambatte digit');
        result += (digit / 16).toString(16).toUpperCase();
    }
    return result;
}

const gambatte = paths.split('\n').filter(path =>
    /^gambatte\/(serial\/|speedchange\/speedchange_(div|key1|lcdoff_tima|ly97|tima))/.test(path) &&
    /_cgb04c_out[0-9A-F]{2}\.gbc$/.test(path));
assert.equal(gambatte.length, 72);
for (const path of gambatte.sort()) {
    await checkBundled(path, 'CGB', (machine, bytes) => {
        frames(machine, 15);
        const expected = path.match(/_out([0-9A-F]{2})\.gbc$/)[1];
        const actual = readHexResult(machine, bytes);
        const knownGap = /tima01_nop_|tima0[23]_2[ab]_/.test(path) &&
            parseInt(actual, 16) === parseInt(expected, 16) - 1;
        report('CGB', path, actual === expected, 'displayed ' + actual, knownGap);
    });
}

console.info(passed + ' matched, ' + gaps + ' known gaps, ' + failed + ' unexpected failures');
if (gaps && process.argv.includes('--strict')) process.exitCode = 1;
