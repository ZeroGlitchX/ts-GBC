// Only host tests need a canvas, input events and a scheduler. Each test owns
// its stores and pending callbacks. No window, document or timer globals change.
import { BrowserHost } from '../dist/browser.js';

export function storage(saves = new Map()) {
    return {
        getItem: key => saves.get(key) ?? null,
        setItem: (key, value) => saves.set(key, value)
    };
}

export function makeBrowser(pads = []) {
    let id = 0;
    const pending = new Map();
    const host = Object.assign(new EventTarget(), {
        localStorage: storage(),
        navigator: { getGamepads: () => pads },
        performance: { now: () => 0 },
        setTimeout(callback, delay) {
            pending.set(++id, { callback, delay });
            return id;
        },
        clearTimeout: key => pending.delete(key)
    });
    const frames = [];
    const context = {
        createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
        putImageData: image => frames.push(image),
        fillRect() {}
    };
    const canvas = Object.assign(new EventTarget(), { getContext: () => context });
    const browser = new BrowserHost(canvas, host);
    const key = (type, code) => canvas.dispatchEvent(Object.assign(new Event(type, { cancelable: true }), { code }));
    return { browser, host, canvas, frames, pending, key };
}
