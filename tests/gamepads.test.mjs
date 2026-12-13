import assert from 'node:assert/strict';
import test from 'node:test';
import { Button, Gameboy } from '../dist/gameboy.js';
import { makeBrowser } from './browser.mjs';

test('existing pads, both layouts, mixed inputs, hotplug and remembered preferences through JOYP', () => {
    const pad = {
        id: 'Test retro pad', index: 1, connected: true, axes: [0, 0],
        buttons: Array.from({ length: 16 }, () => ({ pressed: false }))
    };
    const pads = [null, pad];
    const { browser, host, key } = makeBrowser(pads);
    const { machine: gb, gamepads } = browser;
    const read = group => {
        gb.write(0xff00, group);
        return gb.read(0xff00) & 15;
    };
    const change = (type, gamepad) => {
        const event = new Event(type);
        event.gamepad = gamepad;
        host.dispatchEvent(event);
    };
    assert.equal(gamepads.active, 1);
    assert.equal(gamepads.layout, 'gameboy');
    for (const [index, group, value] of [[0,16,13], [1,16,14], [2,16,13], [3,16,14], [8,16,11], [9,16,7], [10,16,11], [11,16,7],
        [12,32,11], [13,32,7], [14,32,13], [15,32,14]]) {
        pad.buttons[index].pressed = true;
        gamepads.poll();
        assert.equal(read(group), value, 'button ' + index);
        pad.buttons[index].pressed = false;
        gamepads.poll();
    }
    gamepads.setLayout('nes');
    for (const [index, value] of [[0,14], [1,13], [2,13], [3,14], [8,11], [9,7], [10,11], [11,7]]) {
        pad.buttons[index].pressed = true;
        gamepads.poll();
        assert.equal(read(16), value);
        pad.buttons[index].pressed = false;
        gamepads.poll();
    }
    pad.axes = [-0.5, 0.5];
    gamepads.poll();
    assert.equal(read(32), 15);
    pad.axes = [-1,-1];
    pad.buttons[0].pressed = true;
    pad.buttons[14].pressed = true;
    gamepads.poll();
    assert.equal(read(32), 9);
    assert.equal(read(16), 14);
    pad.buttons[14].pressed = false;
    gamepads.poll();
    assert.equal(read(32), 9);

    const second = { ...pad, index: 0, id: 'Test standard pad', axes: [], buttons: [] };
    pads[0] = second;
    change('gamepadconnected', second);
    assert.equal(gamepads.active, 1);
    key('keydown', 'ArrowLeft');
    gamepads.select(0);
    assert.equal(read(32), 13); // Keyboard is still holding Left.
    assert.equal(read(16), 15);
    assert.equal(gamepads.layout, 'gameboy');
    gamepads.select(1);
    assert.equal(gamepads.layout, 'nes');
    gamepads.poll();
    pads[1] = null;
    change('gamepaddisconnected', pad);
    assert.equal(gamepads.active, 0);
    assert.equal(read(32), 13);
    assert.equal(read(16), 15);
    pads[1] = pad;
    change('gamepadconnected', pad);
    gamepads.select(1);
    assert.equal(gamepads.layout, 'nes');
});

test('poll discovers a newly exposed pad and switches layouts with buttons held', () => {
    const reports = [];
    const { machine: gb, gamepads } = makeBrowser(reports).browser;
    const pad = {
        id: 'Retro pad', index: 0, connected: true, axes: [0, -1],
        buttons: Array.from({ length: 12 }, (_, i) => ({ pressed: i === 0 || i === 11 }))
    };
    reports.push(pad);
    const read = group => {
        gb.write(0xff00, group);
        return gb.read(0xff00) & 15;
    };

    gamepads.poll();
    assert.equal(gamepads.active, 0);
    assert.equal(read(0x10), 5); // B + Start
    assert.equal(read(0x20), 11); // Up
    gamepads.setLayout('nes');
    assert.equal(read(0x10), 6); // A + Start
    gamepads.setLayout('gameboy');
    assert.equal(read(0x10), 5);
    reports[0] = null;
    gamepads.poll();
    assert.equal(read(0), 15);
    reports[0] = pad;
    gamepads.poll();
    assert.equal(read(0x10), 5);
});

test('JOYP raises an interrupt when one selected line falls while another rises', () => {
    const gb = new Gameboy();
    gb.write(0xff00, 0x20);
    gb.setButtons(Button.down | Button.a);
    gb.interruptFlags = 0;
    gb.write(0xff00, 0x10);
    assert.equal(gb.read(0xff00) & 15, 14);
    assert.equal(gb.interruptFlags & 0x10, 0x10);
});

test('blur and duplicate keyboard bindings release only their own input', () => {
    const pad = { index: 0, id: 'pad', connected: true, axes: [-1, 0], buttons: [] };
    const { browser, canvas, host, key } = makeBrowser([pad]);
    const { machine } = browser;
    browser.gamepads.poll();
    assert.equal(key('keydown', 'ShiftLeft'), false);
    key('keydown', 'ShiftRight');
    key('keyup', 'ShiftLeft');
    key('keydown', 'KeyZ');
    assert.equal(machine.buttons, Button.left | Button.select | Button.a);
    canvas.dispatchEvent(new Event('blur'));
    assert.equal(machine.buttons, Button.left);
    key('keydown', 'Enter');
    assert.equal(machine.buttons, Button.left | Button.start);
    host.dispatchEvent(new Event('blur'));
    assert.equal(machine.buttons, Button.left);
    assert.equal(key('keydown', 'KeyQ'), true);
});

test('a full button mask updates JOYP once and an unchanged mask cannot wake STOP', () => {
    const machine = new Gameboy();
    machine.write(0xff00, 0);
    machine.setButtons(Button.left | Button.up | Button.a);
    assert.equal(machine.readJoypad(), 0xc8);
    machine.interruptFlags = 0;
    machine.cpu.stopped = true;
    machine.setButtons(Button.left | Button.up | Button.a);
    assert.equal(machine.cpu.stopped, true);
    machine.setButtons(Button.left | Button.up | Button.right); // The same three lines remain low.
    assert.equal(machine.interruptFlags, 0);
    machine.setButtons(Button.down);
    assert.equal(machine.interruptFlags, 0x10);
    assert.equal(machine.cpu.stopped, false);
});

test('8BitDo primary buttons, per-device override, NES layout and disconnect while held', () => {
    const pad = (id, index) => ({
        id, index, connected: true, axes: [],
        buttons: Array.from({ length: 16 }, (_, i) => ({ pressed: i === 0 }))
    });
    const pads = [pad('8BitDo Pro', 0), pad('Standard gamepad', 1)];
    const { browser } = makeBrowser(pads);
    const { machine, gamepads } = browser;
    machine.write(0xff00, 0x10);
    const read = () => machine.read(0xff00) & 15;
    gamepads.poll();
    assert.equal(gamepads.swapPrimary, true);
    assert.equal(read(), 14);
    pads[0].buttons[0].pressed = false;
    pads[0].buttons[1].pressed = true;
    gamepads.poll();
    assert.equal(read(), 13);
    gamepads.setSwapPrimary(false);
    assert.equal(read(), 14);
    gamepads.setLayout('nes');
    assert.equal(read(), 13);
    gamepads.setLayout('gameboy');
    assert.equal(read(), 14);
    gamepads.select(1);
    gamepads.poll();
    assert.equal(gamepads.swapPrimary, false);
    assert.equal(read(), 13);
    gamepads.select(0);
    gamepads.poll();
    assert.equal(gamepads.swapPrimary, false);
    assert.equal(read(), 14);
    pads[0] = null;
    gamepads.poll();
    assert.equal(gamepads.active, 1);
    assert.equal(read(), 13); // The remaining controller still holds B.
    pads[1].buttons[0].pressed = false;
    gamepads.poll();
    assert.equal(read(), 15);
    pads[0] = pad('8bitdo second device', 0);
    gamepads.poll();
    gamepads.select(0);
    gamepads.poll();
    assert.equal(read(), 14);
});

test('multiple contacts, keyboard and pad merge without releasing a shared binding', () => {
    const pad = { index: 0, id: 'pad', connected: true, axes: [0, -1], buttons: [] };
    const pads = [pad];
    const { browser, key, host } = makeBrowser(pads);
    const { machine, gamepads } = browser;
    const seen = [];
    browser.onButtonsChanged = mask => seen.push(mask);
    gamepads.poll();
    browser.setPointer(1, Button.left | Button.up);
    browser.setPointer(2, Button.a);
    browser.setPointer(3, Button.a);
    key('keydown', 'KeyZ');
    browser.releasePointer(2);
    browser.releasePointer(3);
    assert.equal(machine.buttons, Button.a | Button.up | Button.left);
    assert.deepEqual(seen, [Button.up, Button.left | Button.up, Button.left | Button.up | Button.a]);
    pads[0] = null;
    gamepads.poll();
    key('keyup', 'KeyZ');
    assert.equal(machine.buttons, Button.up | Button.left);
    browser.setPointer(1, 0, true);
    assert.equal(machine.buttons, 0);
    browser.setPointer(1, Button.down, true);
    assert.equal(machine.buttons, Button.down);
    host.dispatchEvent(new Event('blur'));
    browser.setPointer(1, Button.left, true);
    assert.equal(machine.buttons, 0);
    browser.setPointer(4, Button.start);
    host.dispatchEvent(new Event('pagehide'));
    assert.equal(machine.buttons, 0);
});
