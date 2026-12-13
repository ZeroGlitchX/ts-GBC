// A state is a versioned stream, never a copy of the machine's object graph.
// Keep the order in each component's syncState stable or bump this version.
const VERSION = 1;
const HEADER = 8; // version and checksum, followed by the ASCII cartridge ID

export function hashBytes(bytes: Uint8Array) {
    let hash = 0x811c9dc5;
    for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i], 0x01000193);
    return hash >>> 0;
}

type Transfer = (state: State) => void;

// Run the same layout to measure, write, validate and finally restore. The
// validation pass returns each register unchanged and skips all memory writes.
export class State {
    private readonly view?: DataView;
    private offset = 0;

    private constructor(private readonly mode: 'size' | 'save' | 'check' | 'load', bytes?: Uint8Array) {
        if (bytes) this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }

    get saving() { return this.mode === 'save'; }
    get loading() { return this.mode === 'load'; }

    static capture(id: string, transfer: Transfer) {
        const size = new State('size');
        transfer(size);
        const bytes = new Uint8Array(HEADER + id.length + size.offset);
        const header = new DataView(bytes.buffer);
        header.setUint32(0, VERSION, true);
        for (let i = 0; i < id.length; i++) bytes[HEADER + i] = id.charCodeAt(i);
        transfer(new State('save', bytes.subarray(HEADER + id.length)));
        header.setUint32(4, hashBytes(bytes.subarray(HEADER)), true);
        return bytes;
    }

    static restore(id: string, bytes: Uint8Array, transfer: Transfer, beforeLoad: () => void) {
        if (bytes.length < HEADER) throw new Error('Incomplete save state');
        const header = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (header.getUint32(0, true) !== VERSION) throw new Error('Unsupported save state version');
        if (header.getUint32(4, true) !== hashBytes(bytes.subarray(HEADER))) {
            throw new Error('Damaged save state');
        }
        for (let i = 0; i < id.length; i++) {
            if (bytes[HEADER + i] !== id.charCodeAt(i)) throw new Error('State belongs to another cartridge or model');
        }
        const data = bytes.subarray(HEADER + id.length);
        const check = new State('check', data);
        transfer(check);
        if (check.offset !== data.length) throw new Error('Invalid save state length');
        beforeLoad();
        transfer(new State('load', data));
    }

    // Float64 preserves long-running cycle counts, audio filter history and
    // fractional clock phases exactly. Bulk memory uses its native bit width.
    private scalar(value: number, min: number, max: number, integer: boolean) {
        const pos = this.offset;
        this.offset += 8;
        if (!this.view) return value;
        const stored = this.saving ? value : this.view.getFloat64(pos, true);
        if (!Number.isFinite(stored) || stored < min || stored > max || (integer && !Number.isSafeInteger(stored))) {
            throw new Error('Invalid save state register');
        }
        if (this.saving) this.view.setFloat64(pos, stored, true);
        return this.loading ? stored : value;
    }

    int(value: number, max = 0xff, min = 0) { return this.scalar(value, min, max, true); }
    real(value: number, min: number, max: number) { return this.scalar(value, min, max, false); }
    flag(value: boolean) { return this.int(Number(value), 1) === 1; }

    block(memory: Uint8Array | Uint16Array) {
        const pos = this.offset;
        this.offset += memory.byteLength;
        if (!this.view || this.mode === 'check') return;
        if (memory instanceof Uint8Array) {
            const region = new Uint8Array(this.view.buffer, this.view.byteOffset + pos, memory.length);
            if (this.saving) region.set(memory);
            else memory.set(region);
        } else {
            for (let i = 0; i < memory.length; i++) {
                if (this.saving) this.view.setUint16(pos + 2 * i, memory[i], true);
                else memory[i] = this.view.getUint16(pos + 2 * i, true);
            }
        }
    }
}
