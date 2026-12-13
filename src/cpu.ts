import type { State } from './saveState.js';

/**
 * Game Boy Color CPU Emulator
 * Based on the Sharp LR35902 (Z80-like) processor
 * Reference: Mesen2 emulator by SourMesen
 **/

// CPU Flags
const Flags = {
    Zero: 0x80,      // Z flag - bit 7
    AddSub: 0x40,    // N flag - bit 6 (set after subtraction)
    HalfCarry: 0x20, // H flag - bit 5
    Carry: 0x10      // C flag - bit 4
};

// Interrupt Sources
const IrqSource = {
    VerticalBlank: 0x01,
    LcdStat: 0x02,
    Timer: 0x04,
    Serial: 0x08,
    Joypad: 0x10
};

// Interrupt vectors
const IrqVector = {
    [IrqSource.VerticalBlank]: 0x40,
    [IrqSource.LcdStat]: 0x48,
    [IrqSource.Timer]: 0x50,
    [IrqSource.Serial]: 0x58,
    [IrqSource.Joypad]: 0x60
};

export interface CpuBus {
    read(addr: number): number;
    write(addr: number, value: number): void;
    writeLcdCycle?(addr: number, value: number): void;
    getIrqRequests(): number;
    clearIrq(source: number): void;
    handleStop?(): boolean;
    execHardware?(tCycles: number): void;
}

class GbCpu {
    memory!: CpuBus;
    cycleCount = 0;
    pc = 0;
    sp = 0xffff;

    a = 0;
    f = 0;
    b = 0;
    c = 0;
    d = 0;
    e = 0;
    h = 0;
    l = 0;

    ime = false;
    eiPending = false;
    halted = false;
    private speedSwitchCycles = 0;
    haltBug = false;
    stopped = false;
    prevIrqVector = 0;

    // Initialize CPU with memory interface
    init(memory: CpuBus) {
        this.memory = memory;
        this.reset();
    }

    // Reset CPU to initial state
    reset() {
        this.pc = 0;
        this.sp = 0xFFFF;
        this.cycleCount = 0;
        this.a = 0;
        this.f = 0;
        this.b = 0;
        this.c = 0;
        this.d = 0;
        this.e = 0;
        this.h = 0;
        this.l = 0;
        this.ime = false;
        this.eiPending = false;
        this.halted = false;
        this.speedSwitchCycles = 0;
        this.haltBug = false;
        this.stopped = false;
        this.prevIrqVector = 0;
    }

    // 16-bit register pairs (getters/setters)
    get af() { return (this.a << 8) | (this.f & 0xF0); }
    set af(value: number) { this.a = (value >> 8) & 0xFF; this.f = value & 0xF0; }

    get bc() { return (this.b << 8) | this.c; }
    set bc(value: number) { this.b = (value >> 8) & 0xFF; this.c = value & 0xFF; }

    get de() { return (this.d << 8) | this.e; }
    set de(value: number) { this.d = (value >> 8) & 0xFF; this.e = value & 0xFF; }

    get hl() { return (this.h << 8) | this.l; }
    set hl(value: number) { this.h = (value >> 8) & 0xFF; this.l = value & 0xFF; }

    // Flag operations
    checkFlag(flag: number) {
        return (this.f & flag) !== 0;
    }

    setFlag(flag: number) {
        this.f |= flag;
    }

    clearFlag(flag: number) {
        this.f &= ~flag;
    }

    setFlagState(flag: number, state: boolean) {
        if (state) {
            this.f |= flag;
        } else {
            this.f &= ~flag;
        }
    }

    // Advance timer, DMA, audio and LCD before the next bus access is sampled.
    advanceCycles(tCycles: number) {
        this.cycleCount += tCycles;
        this.memory?.execHardware?.(tCycles);
    }

    // Memory read/write operations
    read(addr: number) {
        this.advanceCycles(4);
        return this.memory.read(addr);
    }

    write(addr: number, value: number) {
        if (addr >= 0xff40 && addr <= 0xff4b && this.memory.writeLcdCycle) {
            this.memory.writeLcdCycle(addr, value);
            return;
        }
        this.advanceCycles(4);
        this.memory.write(addr, value);
    }

    readOpCode() {
        const value = this.memory.read(this.pc);
        this.pc = (this.pc + 1) & 0xFFFF;
        return value;
    }

    readCode() {
        this.advanceCycles(4);
        const value = this.memory.read(this.pc);
        this.pc = (this.pc + 1) & 0xFFFF;
        return value;
    }

    readCodeWord() {
        const low = this.readCode();
        const high = this.readCode();
        return (high << 8) | low;
    }

    // Stack operations
    pushByte(value: number) {
        this.sp = (this.sp - 1) & 0xFFFF;
        this.write(this.sp, value);
    }

    pushWord(value: number) {
        this.pushByte((value >> 8) & 0xFF);
        this.pushByte(value & 0xFF);
    }

    popWord() {
        const low = this.read(this.sp);
        this.sp = (this.sp + 1) & 0xFFFF;
        const high = this.read(this.sp);
        this.sp = (this.sp + 1) & 0xFFFF;
        return (high << 8) | low;
    }

    // Execute one instruction cycle
    step() {
        // Handle stopped state
        if (this.stopped) {
            this.advanceCycles(4);
            return;
        }

        if (this.halted && this.haltBug) {
            this.processHaltBug();
            return;
        }

        // Clock the opcode fetch (or HALT wait) before sampling interrupt lines.
        // An accepted interrupt uses this M-cycle as the first cycle of entry.
        this.advanceCycles(4);
        this.prevIrqVector = this.memory.getIrqRequests();
        if (this.halted) {
            if (!this.prevIrqVector) {
                if (this.speedSwitchCycles > 0) {
                    this.speedSwitchCycles -= 4;
                    if (this.speedSwitchCycles === 0) this.halted = false;
                }
                return;
            }
            this.speedSwitchCycles = 0;
            this.halted = false;
        }
        if (this.ime && this.prevIrqVector) {
            this.advanceCycles(4);
            this.pushByte(this.pc >> 8);
            const pending = this.memory.getIrqRequests();
            this.pushByte(this.pc & 0xff);
            this.advanceCycles(4);
            const source = pending & -pending;
            this.pc = IrqVector[source] ?? 0;
            if (source) this.memory.clearIrq(source);
            this.eiPending = false;
            this.ime = false;
            return;
        }

        if (this.eiPending) {
            this.eiPending = false;
            this.ime = true;
        }
        const opCode = this.readOpCode();
        this.executeOpCode(opCode);
    }

    processHaltBug() {
        if (this.eiPending) {
            this.eiPending = false;
            this.ime = true;
        }

        this.advanceCycles(4);
        const opCode = this.readOpCode();
        this.pc = (this.pc - 1) & 0xFFFF; // Don't increment PC for first byte (HALT bug)
        this.halted = false;
        this.haltBug = false;
        this.executeOpCode(opCode);
    }

    // ============================================
    // Load Instructions
    // ============================================

    // LD r, n - Load immediate to register
    ld_r_n(setter: (value: number) => void) {
        setter(this.readCode());
    }

    // LD r, r - Load register to register (no cycle cost beyond opcode fetch)
    ld_r_r(value: number) {
        return value;
    }

    // LD r, (HL) - Load from memory at HL
    ld_r_hl() {
        return this.read(this.hl);
    }

    // LD (HL), r - Store register to memory at HL
    ld_hl_r(value: number) {
        this.write(this.hl, value);
    }

    // LD (HL), n - Store immediate to memory at HL
    ld_hl_n() {
        this.write(this.hl, this.readCode());
    }

    // LD A, (BC/DE/nn) - Load A from memory
    ld_a_indirect(addr: number) {
        this.a = this.read(addr);
    }

    // LD (BC/DE/nn), A - Store A to memory
    ld_indirect_a(addr: number) {
        this.write(addr, this.a);
    }

    // LD (nn), SP - Store SP to memory (16-bit)
    ld_nn_sp() {
        const addr = this.readCodeWord();
        this.write(addr, this.sp & 0xFF);
        this.write((addr + 1) & 0xFFFF, (this.sp >> 8) & 0xFF);
    }

    // LD HL, SP+e - Load HL with SP plus signed immediate
    ld_hl_sp_e() {
        let e = this.readCode();
        if (e > 127) e -= 256; // Convert to signed

        const result = (this.sp + e) & 0xFFFF;

        // Flags based on low byte of SP + unsigned e
        const unsignedE = e & 0xFF;
        this.setFlagState(Flags.HalfCarry, (((this.sp & 0xFF) ^ result ^ unsignedE) & 0x10) !== 0);
        this.setFlagState(Flags.Carry, ((this.sp & 0xFF) + unsignedE) > 0xFF);

        this.hl = result;

        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.Zero);

        this.advanceCycles(4);
    }

    // LD SP, HL
    ld_sp_hl() {
        this.sp = this.hl;
        this.advanceCycles(4);
    }

    // LD rr, nn - Load 16-bit immediate
    ld_rr_nn(setter: (value: number) => void) {
        setter(this.readCodeWord());
    }

    // LDI (HL), A - Store A to (HL), increment HL
    ldi_hl_a() {
        this.write(this.hl, this.a);
        this.hl = (this.hl + 1) & 0xFFFF;
    }

    // LDI A, (HL) - Load A from (HL), increment HL
    ldi_a_hl() {
        this.a = this.read(this.hl);
        this.hl = (this.hl + 1) & 0xFFFF;
    }

    // LDD (HL), A - Store A to (HL), decrement HL
    ldd_hl_a() {
        this.write(this.hl, this.a);
        this.hl = (this.hl - 1) & 0xFFFF;
    }

    // LDD A, (HL) - Load A from (HL), decrement HL
    ldd_a_hl() {
        this.a = this.read(this.hl);
        this.hl = (this.hl - 1) & 0xFFFF;
    }

    // LDH (n), A - Store A to 0xFF00+n
    ldh_n_a() {
        const offset = this.readCode();
        this.write(0xFF00 | offset, this.a);
    }

    // LDH A, (n) - Load A from 0xFF00+n
    ldh_a_n() {
        const offset = this.readCode();
        this.a = this.read(0xFF00 | offset);
    }

    // LDH (C), A - Store A to 0xFF00+C
    ldh_c_a() {
        this.write(0xFF00 | this.c, this.a);
    }

    // LDH A, (C) - Load A from 0xFF00+C
    ldh_a_c() {
        this.a = this.read(0xFF00 | this.c);
    }

    // ============================================
    // Arithmetic Instructions
    // ============================================

    // INC r - Increment 8-bit register
    inc_r(value: number) {
        this.setFlagState(Flags.HalfCarry, ((value ^ 1 ^ (value + 1)) & 0x10) !== 0);
        value = (value + 1) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        return value;
    }

    // INC (HL) - Increment memory at HL
    inc_hl() {
        let val = this.read(this.hl);
        val = this.inc_r(val);
        this.write(this.hl, val);
    }

    // INC rr - Increment 16-bit register
    inc_rr(getter: () => number, setter: (value: number) => void) {
        this.advanceCycles(4);
        setter((getter() + 1) & 0xFFFF);
    }

    // INC SP
    inc_sp() {
        this.advanceCycles(4);
        this.sp = (this.sp + 1) & 0xFFFF;
    }

    // DEC r - Decrement 8-bit register
    dec_r(value: number) {
        this.setFlagState(Flags.HalfCarry, (value & 0x0F) === 0x00);
        value = (value - 1) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.setFlag(Flags.AddSub);
        return value;
    }

    // DEC (HL) - Decrement memory at HL
    dec_hl() {
        let val = this.read(this.hl);
        val = this.dec_r(val);
        this.write(this.hl, val);
    }

    // DEC rr - Decrement 16-bit register
    dec_rr(getter: () => number, setter: (value: number) => void) {
        this.advanceCycles(4);
        setter((getter() - 1) & 0xFFFF);
    }

    // DEC SP
    dec_sp() {
        this.sp = (this.sp - 1) & 0xFFFF;
        this.advanceCycles(4);
    }

    // ADD A, n - Add to accumulator
    add_a(value: number) {
        const result = this.a + value;
        this.setFlagState(Flags.HalfCarry, ((this.a ^ value ^ result) & 0x10) !== 0);
        this.a = result & 0xFF;
        this.setFlagState(Flags.Carry, result > 0xFF);
        this.setFlagState(Flags.Zero, this.a === 0);
        this.clearFlag(Flags.AddSub);
    }

    // ADD HL, rr - Add 16-bit to HL
    add_hl(value: number) {
        const result = this.hl + value;
        this.setFlagState(Flags.HalfCarry, ((this.hl ^ value ^ result) & 0x1000) !== 0);
        this.hl = result & 0xFFFF;
        this.setFlagState(Flags.Carry, result > 0xFFFF);
        this.clearFlag(Flags.AddSub);
        this.advanceCycles(4);
    }

    // ADD SP, e - Add signed immediate to SP
    add_sp_e() {
        let e = this.readCode();
        if (e > 127) e -= 256; // Convert to signed

        const result = ((this.sp & 0xFF) + (e & 0xFF)) & 0x1FF;

        this.setFlagState(Flags.HalfCarry, (((this.sp & 0xFF) ^ result ^ (e & 0xFF)) & 0x10) !== 0);
        this.setFlagState(Flags.Carry, result > 0xFF);

        this.sp = (this.sp + e) & 0xFFFF;

        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.Zero);

        this.advanceCycles(8);
    }

    // ADC A, n - Add with carry
    adc_a(value: number) {
        const carry = (this.f & Flags.Carry) >> 4;
        const result = this.a + value + carry;
        this.setFlagState(Flags.HalfCarry, (this.a & 0x0F) + (value & 0x0F) + carry > 0x0F);
        this.a = result & 0xFF;
        this.setFlagState(Flags.Carry, result > 0xFF);
        this.setFlagState(Flags.Zero, this.a === 0);
        this.clearFlag(Flags.AddSub);
    }

    // SUB n - Subtract from accumulator
    sub_a(value: number) {
        const result = this.a - value;
        this.setFlagState(Flags.HalfCarry, (this.a & 0x0F) < (value & 0x0F));
        this.a = result & 0xFF;
        this.setFlagState(Flags.Carry, result < 0);
        this.setFlagState(Flags.Zero, this.a === 0);
        this.setFlag(Flags.AddSub);
    }

    // SBC A, n - Subtract with carry
    sbc_a(value: number) {
        const carry = (this.f & Flags.Carry) >> 4;
        const result = this.a - value - carry;
        this.setFlagState(Flags.HalfCarry, (this.a & 0x0F) < (value & 0x0F) + carry);
        this.a = result & 0xFF;
        this.setFlagState(Flags.Carry, result < 0);
        this.setFlagState(Flags.Zero, this.a === 0);
        this.setFlag(Flags.AddSub);
    }

    // AND n - Logical AND with accumulator
    and_a(value: number) {
        this.a &= value;
        this.setFlagState(Flags.Zero, this.a === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.Carry);
        this.setFlag(Flags.HalfCarry);
    }

    // OR n - Logical OR with accumulator
    or_a(value: number) {
        this.a |= value;
        this.setFlagState(Flags.Zero, this.a === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.Carry);
        this.clearFlag(Flags.HalfCarry);
    }

    // XOR n - Logical XOR with accumulator
    xor_a(value: number) {
        this.a ^= value;
        this.setFlagState(Flags.Zero, this.a === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.Carry);
        this.clearFlag(Flags.HalfCarry);
    }

    // CP n - Compare (subtract without storing result)
    cp_a(value: number) {
        const result = this.a - value;
        this.setFlagState(Flags.Carry, result < 0);
        this.setFlagState(Flags.HalfCarry, ((this.a ^ value ^ result) & 0x10) !== 0);
        this.setFlagState(Flags.Zero, (result & 0xFF) === 0);
        this.setFlag(Flags.AddSub);
    }

    // DAA - Decimal Adjust Accumulator
    daa() {
        if (this.checkFlag(Flags.AddSub)) {
            if (this.checkFlag(Flags.Carry)) {
                this.a = (this.a - 0x60) & 0xFF;
            }
            if (this.checkFlag(Flags.HalfCarry)) {
                this.a = (this.a - 0x06) & 0xFF;
            }
        } else {
            if (this.checkFlag(Flags.Carry) || this.a > 0x99) {
                this.a = (this.a + 0x60) & 0xFF;
                this.setFlag(Flags.Carry);
            }
            if (this.checkFlag(Flags.HalfCarry) || (this.a & 0x0F) > 0x09) {
                this.a = (this.a + 0x06) & 0xFF;
            }
        }
        this.setFlagState(Flags.Zero, this.a === 0);
        this.clearFlag(Flags.HalfCarry);
    }

    // CPL - Complement accumulator
    cpl() {
        this.a ^= 0xFF;
        this.setFlag(Flags.AddSub);
        this.setFlag(Flags.HalfCarry);
    }

    // SCF - Set carry flag
    scf() {
        this.setFlag(Flags.Carry);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
    }

    // CCF - Complement carry flag
    ccf() {
        this.f ^= Flags.Carry;
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
    }

    // ============================================
    // Rotation and Shift Instructions
    // ============================================

    // RLC - Rotate left (carry = bit 7)
    rlc(value: number) {
        this.setFlagState(Flags.Carry, (value & 0x80) !== 0);
        value = ((value << 1) | ((value & 0x80) >> 7)) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // RLC (HL)
    rlc_hl() {
        let val = this.read(this.hl);
        val = this.rlc(val);
        this.write(this.hl, val);
    }

    // RLCA - Rotate A left (no zero flag)
    rlca() {
        this.a = this.rlc(this.a);
        this.clearFlag(Flags.Zero);
    }

    // RRC - Rotate right (carry = bit 0)
    rrc(value: number) {
        this.setFlagState(Flags.Carry, (value & 0x01) !== 0);
        value = ((value >> 1) | ((value & 0x01) << 7)) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // RRC (HL)
    rrc_hl() {
        let val = this.read(this.hl);
        val = this.rrc(val);
        this.write(this.hl, val);
    }

    // RRCA - Rotate A right (no zero flag)
    rrca() {
        this.a = this.rrc(this.a);
        this.clearFlag(Flags.Zero);
    }

    // RL - Rotate left through carry
    rl(value: number) {
        const carry = this.checkFlag(Flags.Carry) ? 1 : 0;
        this.setFlagState(Flags.Carry, (value & 0x80) !== 0);
        value = ((value << 1) | carry) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // RL (HL)
    rl_hl() {
        let val = this.read(this.hl);
        val = this.rl(val);
        this.write(this.hl, val);
    }

    // RLA - Rotate A left through carry (no zero flag)
    rla() {
        this.a = this.rl(this.a);
        this.clearFlag(Flags.Zero);
    }

    // RR - Rotate right through carry
    rr(value: number) {
        const carry = this.checkFlag(Flags.Carry) ? 0x80 : 0;
        this.setFlagState(Flags.Carry, (value & 0x01) !== 0);
        value = ((value >> 1) | carry) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // RR (HL)
    rr_hl() {
        let val = this.read(this.hl);
        val = this.rr(val);
        this.write(this.hl, val);
    }

    // RRA - Rotate A right through carry (no zero flag)
    rra() {
        this.a = this.rr(this.a);
        this.clearFlag(Flags.Zero);
    }

    // SLA - Shift left arithmetic (bit 0 = 0)
    sla(value: number) {
        this.setFlagState(Flags.Carry, (value & 0x80) !== 0);
        value = (value << 1) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // SLA (HL)
    sla_hl() {
        let val = this.read(this.hl);
        val = this.sla(val);
        this.write(this.hl, val);
    }

    // SRA - Shift right arithmetic (bit 7 unchanged)
    sra(value: number) {
        this.setFlagState(Flags.Carry, (value & 0x01) !== 0);
        value = ((value & 0x80) | (value >> 1)) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // SRA (HL)
    sra_hl() {
        let val = this.read(this.hl);
        val = this.sra(val);
        this.write(this.hl, val);
    }

    // SRL - Shift right logical (bit 7 = 0)
    srl(value: number) {
        this.setFlagState(Flags.Carry, (value & 0x01) !== 0);
        value = (value >> 1) & 0xFF;
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // SRL (HL)
    srl_hl() {
        let val = this.read(this.hl);
        val = this.srl(val);
        this.write(this.hl, val);
    }

    // SWAP - Swap nibbles
    swap(value: number) {
        value = ((value & 0x0F) << 4) | (value >> 4);
        this.setFlagState(Flags.Zero, value === 0);
        this.clearFlag(Flags.AddSub);
        this.clearFlag(Flags.Carry);
        this.clearFlag(Flags.HalfCarry);
        return value;
    }

    // SWAP (HL)
    swap_hl() {
        let val = this.read(this.hl);
        val = this.swap(val);
        this.write(this.hl, val);
    }

    // ============================================
    // Bit Instructions
    // ============================================

    // BIT b, r - Test bit
    bit(bit: number, value: number) {
        this.setFlagState(Flags.Zero, (value & (1 << bit)) === 0);
        this.clearFlag(Flags.AddSub);
        this.setFlag(Flags.HalfCarry);
    }

    // BIT b, (HL)
    bit_hl(bit: number) {
        this.bit(bit, this.read(this.hl));
    }

    // RES b, r - Reset bit
    res(bit: number, value: number) {
        return value & ~(1 << bit);
    }

    // RES b, (HL)
    res_hl(bit: number) {
        let val = this.read(this.hl);
        val = this.res(bit, val);
        this.write(this.hl, val);
    }

    // SET b, r - Set bit
    set(bit: number, value: number) {
        return value | (1 << bit);
    }

    // SET b, (HL)
    set_hl(bit: number) {
        let val = this.read(this.hl);
        val = this.set(bit, val);
        this.write(this.hl, val);
    }

    // ============================================
    // Jump Instructions
    // ============================================

    // JP nn - Jump to address
    jp(addr: number) {
        this.pc = addr;
        this.advanceCycles(4);
    }

    // JP HL - Jump to HL
    jp_hl() {
        this.pc = this.hl;
    }

    // JP cc, nn - Conditional jump
    jp_cc(condition: boolean, addr: number) {
        if (condition) {
            this.pc = addr;
            this.advanceCycles(4);
        }
    }

    // JR e - Relative jump
    jr(offset: number) {
        if (offset > 127) offset -= 256;
        this.pc = (this.pc + offset) & 0xFFFF;
        this.advanceCycles(4);
    }

    // JR cc, e - Conditional relative jump
    jr_cc(condition: boolean, offset: number) {
        if (condition) {
            if (offset > 127) offset -= 256;
            this.pc = (this.pc + offset) & 0xFFFF;
            this.advanceCycles(4);
        }
    }

    // CALL nn - Call subroutine
    call(addr: number) {
        this.advanceCycles(4);
        this.pushWord(this.pc);
        this.pc = addr;
    }

    // CALL cc, nn - Conditional call
    call_cc(condition: boolean, addr: number) {
        if (condition) {
            this.advanceCycles(4);
            this.pushWord(this.pc);
            this.pc = addr;
        }
    }

    // RET - Return from subroutine
    ret() {
        this.pc = this.popWord();
        this.advanceCycles(4);
    }

    // RET cc - Conditional return
    ret_cc(condition: boolean) {
        this.advanceCycles(4);
        if (condition) {
            this.pc = this.popWord();
            this.advanceCycles(4);
        }
    }

    // RETI - Return and enable interrupts
    reti() {
        this.pc = this.popWord();
        this.ime = true;
        this.advanceCycles(4);
    }

    // RST n - Restart (call to fixed address)
    rst(addr: number) {
        this.advanceCycles(4);
        this.pushWord(this.pc);
        this.pc = addr;
    }

    // ============================================
    // Stack Instructions
    // ============================================

    // PUSH rr - Push 16-bit register
    push_rr(value: number) {
        this.advanceCycles(4);
        this.pushWord(value);
    }

    // POP rr - Pop 16-bit register
    pop_rr() {
        return this.popWord();
    }

    // POP AF - Pop to AF (flags masked)
    pop_af() {
        this.af = this.popWord() & 0xFFF0;
    }

    // ============================================
    // Miscellaneous Instructions
    // ============================================

    // NOP - No operation
    nop() {
        // Do nothing
    }

    // HALT - Halt CPU until interrupt
    halt() {
        const irqRequests = this.memory.getIrqRequests();
        const irqEnable = this.memory.read(0xFFFF);

        if (this.ime || (irqRequests & irqEnable) === 0) {
            this.halted = true;
        } else {
            // HALT bug - execution continues but PC not incremented for first byte
            this.halted = true;
            this.haltBug = true;
        }
    }

    // STOP - Stop CPU and LCD
    stop() {
        this.readCode(); // Skip next byte (unused operand)
        if (this.memory.handleStop?.()) {
            // Count in the destination clock domain. Nintendo specifies about
            // 16 ms entering double speed and 32 ms returning to normal.
            if (!this.memory.getIrqRequests()) {
                this.speedSwitchCycles = 0x20000;
                this.halted = true;
            }
            return;
        }
        this.stopped = true;
        this.halted = true;
    }

    // DI - Disable interrupts
    di() {
        this.ime = false;
    }

    // EI - Enable interrupts (delayed by one instruction)
    ei() {
        this.eiPending = true;
    }

    // Invalid opcode
    invalidOp() {
        // Disable all IRQs
        this.memory.write(0xFFFF, 0);
        // Halt CPU permanently
        this.halted = true;
    }

    // ============================================
    // Opcode Execution
    // ============================================
    executeOpCode(opCode: number) {
        switch (opCode) {
            // 0x00 - 0x0F
            case 0x00: this.nop(); break;
            case 0x01: this.bc = this.readCodeWord(); break;
            case 0x02: this.write(this.bc, this.a); break;
            case 0x03: this.inc_rr(() => this.bc, v => this.bc = v); break;
            case 0x04: this.b = this.inc_r(this.b); break;
            case 0x05: this.b = this.dec_r(this.b); break;
            case 0x06: this.b = this.readCode(); break;
            case 0x07: this.rlca(); break;
            case 0x08: this.ld_nn_sp(); break;
            case 0x09: this.add_hl(this.bc); break;
            case 0x0A: this.a = this.read(this.bc); break;
            case 0x0B: this.dec_rr(() => this.bc, v => this.bc = v); break;
            case 0x0C: this.c = this.inc_r(this.c); break;
            case 0x0D: this.c = this.dec_r(this.c); break;
            case 0x0E: this.c = this.readCode(); break;
            case 0x0F: this.rrca(); break;

            // 0x10 - 0x1F
            case 0x10: this.stop(); break;
            case 0x11: this.de = this.readCodeWord(); break;
            case 0x12: this.write(this.de, this.a); break;
            case 0x13: this.inc_rr(() => this.de, v => this.de = v); break;
            case 0x14: this.d = this.inc_r(this.d); break;
            case 0x15: this.d = this.dec_r(this.d); break;
            case 0x16: this.d = this.readCode(); break;
            case 0x17: this.rla(); break;
            case 0x18: this.jr(this.readCode()); break;
            case 0x19: this.add_hl(this.de); break;
            case 0x1A: this.a = this.read(this.de); break;
            case 0x1B: this.dec_rr(() => this.de, v => this.de = v); break;
            case 0x1C: this.e = this.inc_r(this.e); break;
            case 0x1D: this.e = this.dec_r(this.e); break;
            case 0x1E: this.e = this.readCode(); break;
            case 0x1F: this.rra(); break;

            // 0x20 - 0x2F
            case 0x20: this.jr_cc(!this.checkFlag(Flags.Zero), this.readCode()); break;
            case 0x21: this.hl = this.readCodeWord(); break;
            case 0x22: this.ldi_hl_a(); break;
            case 0x23: this.inc_rr(() => this.hl, v => this.hl = v); break;
            case 0x24: this.h = this.inc_r(this.h); break;
            case 0x25: this.h = this.dec_r(this.h); break;
            case 0x26: this.h = this.readCode(); break;
            case 0x27: this.daa(); break;
            case 0x28: this.jr_cc(this.checkFlag(Flags.Zero), this.readCode()); break;
            case 0x29: this.add_hl(this.hl); break;
            case 0x2A: this.ldi_a_hl(); break;
            case 0x2B: this.dec_rr(() => this.hl, v => this.hl = v); break;
            case 0x2C: this.l = this.inc_r(this.l); break;
            case 0x2D: this.l = this.dec_r(this.l); break;
            case 0x2E: this.l = this.readCode(); break;
            case 0x2F: this.cpl(); break;

            // 0x30 - 0x3F
            case 0x30: this.jr_cc(!this.checkFlag(Flags.Carry), this.readCode()); break;
            case 0x31: this.sp = this.readCodeWord(); break;
            case 0x32: this.ldd_hl_a(); break;
            case 0x33: this.inc_sp(); break;
            case 0x34: this.inc_hl(); break;
            case 0x35: this.dec_hl(); break;
            case 0x36: this.ld_hl_n(); break;
            case 0x37: this.scf(); break;
            case 0x38: this.jr_cc(this.checkFlag(Flags.Carry), this.readCode()); break;
            case 0x39: this.add_hl(this.sp); break;
            case 0x3A: this.ldd_a_hl(); break;
            case 0x3B: this.dec_sp(); break;
            case 0x3C: this.a = this.inc_r(this.a); break;
            case 0x3D: this.a = this.dec_r(this.a); break;
            case 0x3E: this.a = this.readCode(); break;
            case 0x3F: this.ccf(); break;

            // 0x40 - 0x4F: LD B/C, r
            case 0x40: break; // LD B, B
            case 0x41: this.b = this.c; break;
            case 0x42: this.b = this.d; break;
            case 0x43: this.b = this.e; break;
            case 0x44: this.b = this.h; break;
            case 0x45: this.b = this.l; break;
            case 0x46: this.b = this.read(this.hl); break;
            case 0x47: this.b = this.a; break;
            case 0x48: this.c = this.b; break;
            case 0x49: break; // LD C, C
            case 0x4A: this.c = this.d; break;
            case 0x4B: this.c = this.e; break;
            case 0x4C: this.c = this.h; break;
            case 0x4D: this.c = this.l; break;
            case 0x4E: this.c = this.read(this.hl); break;
            case 0x4F: this.c = this.a; break;

            // 0x50 - 0x5F: LD D/E, r
            case 0x50: this.d = this.b; break;
            case 0x51: this.d = this.c; break;
            case 0x52: break; // LD D, D
            case 0x53: this.d = this.e; break;
            case 0x54: this.d = this.h; break;
            case 0x55: this.d = this.l; break;
            case 0x56: this.d = this.read(this.hl); break;
            case 0x57: this.d = this.a; break;
            case 0x58: this.e = this.b; break;
            case 0x59: this.e = this.c; break;
            case 0x5A: this.e = this.d; break;
            case 0x5B: break; // LD E, E
            case 0x5C: this.e = this.h; break;
            case 0x5D: this.e = this.l; break;
            case 0x5E: this.e = this.read(this.hl); break;
            case 0x5F: this.e = this.a; break;

            // 0x60 - 0x6F: LD H/L, r
            case 0x60: this.h = this.b; break;
            case 0x61: this.h = this.c; break;
            case 0x62: this.h = this.d; break;
            case 0x63: this.h = this.e; break;
            case 0x64: break; // LD H, H
            case 0x65: this.h = this.l; break;
            case 0x66: this.h = this.read(this.hl); break;
            case 0x67: this.h = this.a; break;
            case 0x68: this.l = this.b; break;
            case 0x69: this.l = this.c; break;
            case 0x6A: this.l = this.d; break;
            case 0x6B: this.l = this.e; break;
            case 0x6C: this.l = this.h; break;
            case 0x6D: break; // LD L, L
            case 0x6E: this.l = this.read(this.hl); break;
            case 0x6F: this.l = this.a; break;

            // 0x70 - 0x7F: LD (HL), r and LD A, r
            case 0x70: this.write(this.hl, this.b); break;
            case 0x71: this.write(this.hl, this.c); break;
            case 0x72: this.write(this.hl, this.d); break;
            case 0x73: this.write(this.hl, this.e); break;
            case 0x74: this.write(this.hl, this.h); break;
            case 0x75: this.write(this.hl, this.l); break;
            case 0x76: this.halt(); break;
            case 0x77: this.write(this.hl, this.a); break;
            case 0x78: this.a = this.b; break;
            case 0x79: this.a = this.c; break;
            case 0x7A: this.a = this.d; break;
            case 0x7B: this.a = this.e; break;
            case 0x7C: this.a = this.h; break;
            case 0x7D: this.a = this.l; break;
            case 0x7E: this.a = this.read(this.hl); break;
            case 0x7F: break; // LD A, A

            // 0x80 - 0x8F: ADD A, r and ADC A, r
            case 0x80: this.add_a(this.b); break;
            case 0x81: this.add_a(this.c); break;
            case 0x82: this.add_a(this.d); break;
            case 0x83: this.add_a(this.e); break;
            case 0x84: this.add_a(this.h); break;
            case 0x85: this.add_a(this.l); break;
            case 0x86: this.add_a(this.read(this.hl)); break;
            case 0x87: this.add_a(this.a); break;
            case 0x88: this.adc_a(this.b); break;
            case 0x89: this.adc_a(this.c); break;
            case 0x8A: this.adc_a(this.d); break;
            case 0x8B: this.adc_a(this.e); break;
            case 0x8C: this.adc_a(this.h); break;
            case 0x8D: this.adc_a(this.l); break;
            case 0x8E: this.adc_a(this.read(this.hl)); break;
            case 0x8F: this.adc_a(this.a); break;

            // 0x90 - 0x9F: SUB r and SBC A, r
            case 0x90: this.sub_a(this.b); break;
            case 0x91: this.sub_a(this.c); break;
            case 0x92: this.sub_a(this.d); break;
            case 0x93: this.sub_a(this.e); break;
            case 0x94: this.sub_a(this.h); break;
            case 0x95: this.sub_a(this.l); break;
            case 0x96: this.sub_a(this.read(this.hl)); break;
            case 0x97: this.sub_a(this.a); break;
            case 0x98: this.sbc_a(this.b); break;
            case 0x99: this.sbc_a(this.c); break;
            case 0x9A: this.sbc_a(this.d); break;
            case 0x9B: this.sbc_a(this.e); break;
            case 0x9C: this.sbc_a(this.h); break;
            case 0x9D: this.sbc_a(this.l); break;
            case 0x9E: this.sbc_a(this.read(this.hl)); break;
            case 0x9F: this.sbc_a(this.a); break;

            // 0xA0 - 0xAF: AND r and XOR r
            case 0xA0: this.and_a(this.b); break;
            case 0xA1: this.and_a(this.c); break;
            case 0xA2: this.and_a(this.d); break;
            case 0xA3: this.and_a(this.e); break;
            case 0xA4: this.and_a(this.h); break;
            case 0xA5: this.and_a(this.l); break;
            case 0xA6: this.and_a(this.read(this.hl)); break;
            case 0xA7: this.and_a(this.a); break;
            case 0xA8: this.xor_a(this.b); break;
            case 0xA9: this.xor_a(this.c); break;
            case 0xAA: this.xor_a(this.d); break;
            case 0xAB: this.xor_a(this.e); break;
            case 0xAC: this.xor_a(this.h); break;
            case 0xAD: this.xor_a(this.l); break;
            case 0xAE: this.xor_a(this.read(this.hl)); break;
            case 0xAF: this.xor_a(this.a); break;

            // 0xB0 - 0xBF: OR r and CP r
            case 0xB0: this.or_a(this.b); break;
            case 0xB1: this.or_a(this.c); break;
            case 0xB2: this.or_a(this.d); break;
            case 0xB3: this.or_a(this.e); break;
            case 0xB4: this.or_a(this.h); break;
            case 0xB5: this.or_a(this.l); break;
            case 0xB6: this.or_a(this.read(this.hl)); break;
            case 0xB7: this.or_a(this.a); break;
            case 0xB8: this.cp_a(this.b); break;
            case 0xB9: this.cp_a(this.c); break;
            case 0xBA: this.cp_a(this.d); break;
            case 0xBB: this.cp_a(this.e); break;
            case 0xBC: this.cp_a(this.h); break;
            case 0xBD: this.cp_a(this.l); break;
            case 0xBE: this.cp_a(this.read(this.hl)); break;
            case 0xBF: this.cp_a(this.a); break;

            // 0xC0 - 0xCF
            case 0xC0: this.ret_cc(!this.checkFlag(Flags.Zero)); break;
            case 0xC1: this.bc = this.pop_rr(); break;
            case 0xC2: this.jp_cc(!this.checkFlag(Flags.Zero), this.readCodeWord()); break;
            case 0xC3: this.jp(this.readCodeWord()); break;
            case 0xC4: this.call_cc(!this.checkFlag(Flags.Zero), this.readCodeWord()); break;
            case 0xC5: this.push_rr(this.bc); break;
            case 0xC6: this.add_a(this.readCode()); break;
            case 0xC7: this.rst(0x00); break;
            case 0xC8: this.ret_cc(this.checkFlag(Flags.Zero)); break;
            case 0xC9: this.ret(); break;
            case 0xCA: this.jp_cc(this.checkFlag(Flags.Zero), this.readCodeWord()); break;
            case 0xCB: this.executeCBOpCode(this.readCode()); break;
            case 0xCC: this.call_cc(this.checkFlag(Flags.Zero), this.readCodeWord()); break;
            case 0xCD: this.call(this.readCodeWord()); break;
            case 0xCE: this.adc_a(this.readCode()); break;
            case 0xCF: this.rst(0x08); break;

            // 0xD0 - 0xDF
            case 0xD0: this.ret_cc(!this.checkFlag(Flags.Carry)); break;
            case 0xD1: this.de = this.pop_rr(); break;
            case 0xD2: this.jp_cc(!this.checkFlag(Flags.Carry), this.readCodeWord()); break;
            case 0xD3: this.invalidOp(); break;
            case 0xD4: this.call_cc(!this.checkFlag(Flags.Carry), this.readCodeWord()); break;
            case 0xD5: this.push_rr(this.de); break;
            case 0xD6: this.sub_a(this.readCode()); break;
            case 0xD7: this.rst(0x10); break;
            case 0xD8: this.ret_cc(this.checkFlag(Flags.Carry)); break;
            case 0xD9: this.reti(); break;
            case 0xDA: this.jp_cc(this.checkFlag(Flags.Carry), this.readCodeWord()); break;
            case 0xDB: this.invalidOp(); break;
            case 0xDC: this.call_cc(this.checkFlag(Flags.Carry), this.readCodeWord()); break;
            case 0xDD: this.invalidOp(); break;
            case 0xDE: this.sbc_a(this.readCode()); break;
            case 0xDF: this.rst(0x18); break;

            // 0xE0 - 0xEF
            case 0xE0: this.ldh_n_a(); break;
            case 0xE1: this.hl = this.pop_rr(); break;
            case 0xE2: this.ldh_c_a(); break;
            case 0xE3: this.invalidOp(); break;
            case 0xE4: this.invalidOp(); break;
            case 0xE5: this.push_rr(this.hl); break;
            case 0xE6: this.and_a(this.readCode()); break;
            case 0xE7: this.rst(0x20); break;
            case 0xE8: this.add_sp_e(); break;
            case 0xE9: this.jp_hl(); break;
            case 0xEA: this.write(this.readCodeWord(), this.a); break;
            case 0xEB: this.invalidOp(); break;
            case 0xEC: this.invalidOp(); break;
            case 0xED: this.invalidOp(); break;
            case 0xEE: this.xor_a(this.readCode()); break;
            case 0xEF: this.rst(0x28); break;

            // 0xF0 - 0xFF
            case 0xF0: this.ldh_a_n(); break;
            case 0xF1: this.pop_af(); break;
            case 0xF2: this.ldh_a_c(); break;
            case 0xF3: this.di(); break;
            case 0xF4: this.invalidOp(); break;
            case 0xF5: this.push_rr(this.af); break;
            case 0xF6: this.or_a(this.readCode()); break;
            case 0xF7: this.rst(0x30); break;
            case 0xF8: this.ld_hl_sp_e(); break;
            case 0xF9: this.ld_sp_hl(); break;
            case 0xFA: this.a = this.read(this.readCodeWord()); break;
            case 0xFB: this.ei(); break;
            case 0xFC: this.invalidOp(); break;
            case 0xFD: this.invalidOp(); break;
            case 0xFE: this.cp_a(this.readCode()); break;
            case 0xFF: this.rst(0x38); break;
        }
    }

    // CB-prefixed opcode execution
    executeCBOpCode(opCode: number) {
        switch (opCode) {
            // 0x00 - 0x0F: RLC r, RRC r
            case 0x00: this.b = this.rlc(this.b); break;
            case 0x01: this.c = this.rlc(this.c); break;
            case 0x02: this.d = this.rlc(this.d); break;
            case 0x03: this.e = this.rlc(this.e); break;
            case 0x04: this.h = this.rlc(this.h); break;
            case 0x05: this.l = this.rlc(this.l); break;
            case 0x06: this.rlc_hl(); break;
            case 0x07: this.a = this.rlc(this.a); break;
            case 0x08: this.b = this.rrc(this.b); break;
            case 0x09: this.c = this.rrc(this.c); break;
            case 0x0A: this.d = this.rrc(this.d); break;
            case 0x0B: this.e = this.rrc(this.e); break;
            case 0x0C: this.h = this.rrc(this.h); break;
            case 0x0D: this.l = this.rrc(this.l); break;
            case 0x0E: this.rrc_hl(); break;
            case 0x0F: this.a = this.rrc(this.a); break;

            // 0x10 - 0x1F: RL r, RR r
            case 0x10: this.b = this.rl(this.b); break;
            case 0x11: this.c = this.rl(this.c); break;
            case 0x12: this.d = this.rl(this.d); break;
            case 0x13: this.e = this.rl(this.e); break;
            case 0x14: this.h = this.rl(this.h); break;
            case 0x15: this.l = this.rl(this.l); break;
            case 0x16: this.rl_hl(); break;
            case 0x17: this.a = this.rl(this.a); break;
            case 0x18: this.b = this.rr(this.b); break;
            case 0x19: this.c = this.rr(this.c); break;
            case 0x1A: this.d = this.rr(this.d); break;
            case 0x1B: this.e = this.rr(this.e); break;
            case 0x1C: this.h = this.rr(this.h); break;
            case 0x1D: this.l = this.rr(this.l); break;
            case 0x1E: this.rr_hl(); break;
            case 0x1F: this.a = this.rr(this.a); break;

            // 0x20 - 0x2F: SLA r, SRA r
            case 0x20: this.b = this.sla(this.b); break;
            case 0x21: this.c = this.sla(this.c); break;
            case 0x22: this.d = this.sla(this.d); break;
            case 0x23: this.e = this.sla(this.e); break;
            case 0x24: this.h = this.sla(this.h); break;
            case 0x25: this.l = this.sla(this.l); break;
            case 0x26: this.sla_hl(); break;
            case 0x27: this.a = this.sla(this.a); break;
            case 0x28: this.b = this.sra(this.b); break;
            case 0x29: this.c = this.sra(this.c); break;
            case 0x2A: this.d = this.sra(this.d); break;
            case 0x2B: this.e = this.sra(this.e); break;
            case 0x2C: this.h = this.sra(this.h); break;
            case 0x2D: this.l = this.sra(this.l); break;
            case 0x2E: this.sra_hl(); break;
            case 0x2F: this.a = this.sra(this.a); break;

            // 0x30 - 0x3F: SWAP r, SRL r
            case 0x30: this.b = this.swap(this.b); break;
            case 0x31: this.c = this.swap(this.c); break;
            case 0x32: this.d = this.swap(this.d); break;
            case 0x33: this.e = this.swap(this.e); break;
            case 0x34: this.h = this.swap(this.h); break;
            case 0x35: this.l = this.swap(this.l); break;
            case 0x36: this.swap_hl(); break;
            case 0x37: this.a = this.swap(this.a); break;
            case 0x38: this.b = this.srl(this.b); break;
            case 0x39: this.c = this.srl(this.c); break;
            case 0x3A: this.d = this.srl(this.d); break;
            case 0x3B: this.e = this.srl(this.e); break;
            case 0x3C: this.h = this.srl(this.h); break;
            case 0x3D: this.l = this.srl(this.l); break;
            case 0x3E: this.srl_hl(); break;
            case 0x3F: this.a = this.srl(this.a); break;

            // 0x40 - 0x7F: BIT b, r
            case 0x40: this.bit(0, this.b); break;
            case 0x41: this.bit(0, this.c); break;
            case 0x42: this.bit(0, this.d); break;
            case 0x43: this.bit(0, this.e); break;
            case 0x44: this.bit(0, this.h); break;
            case 0x45: this.bit(0, this.l); break;
            case 0x46: this.bit_hl(0); break;
            case 0x47: this.bit(0, this.a); break;
            case 0x48: this.bit(1, this.b); break;
            case 0x49: this.bit(1, this.c); break;
            case 0x4A: this.bit(1, this.d); break;
            case 0x4B: this.bit(1, this.e); break;
            case 0x4C: this.bit(1, this.h); break;
            case 0x4D: this.bit(1, this.l); break;
            case 0x4E: this.bit_hl(1); break;
            case 0x4F: this.bit(1, this.a); break;
            case 0x50: this.bit(2, this.b); break;
            case 0x51: this.bit(2, this.c); break;
            case 0x52: this.bit(2, this.d); break;
            case 0x53: this.bit(2, this.e); break;
            case 0x54: this.bit(2, this.h); break;
            case 0x55: this.bit(2, this.l); break;
            case 0x56: this.bit_hl(2); break;
            case 0x57: this.bit(2, this.a); break;
            case 0x58: this.bit(3, this.b); break;
            case 0x59: this.bit(3, this.c); break;
            case 0x5A: this.bit(3, this.d); break;
            case 0x5B: this.bit(3, this.e); break;
            case 0x5C: this.bit(3, this.h); break;
            case 0x5D: this.bit(3, this.l); break;
            case 0x5E: this.bit_hl(3); break;
            case 0x5F: this.bit(3, this.a); break;
            case 0x60: this.bit(4, this.b); break;
            case 0x61: this.bit(4, this.c); break;
            case 0x62: this.bit(4, this.d); break;
            case 0x63: this.bit(4, this.e); break;
            case 0x64: this.bit(4, this.h); break;
            case 0x65: this.bit(4, this.l); break;
            case 0x66: this.bit_hl(4); break;
            case 0x67: this.bit(4, this.a); break;
            case 0x68: this.bit(5, this.b); break;
            case 0x69: this.bit(5, this.c); break;
            case 0x6A: this.bit(5, this.d); break;
            case 0x6B: this.bit(5, this.e); break;
            case 0x6C: this.bit(5, this.h); break;
            case 0x6D: this.bit(5, this.l); break;
            case 0x6E: this.bit_hl(5); break;
            case 0x6F: this.bit(5, this.a); break;
            case 0x70: this.bit(6, this.b); break;
            case 0x71: this.bit(6, this.c); break;
            case 0x72: this.bit(6, this.d); break;
            case 0x73: this.bit(6, this.e); break;
            case 0x74: this.bit(6, this.h); break;
            case 0x75: this.bit(6, this.l); break;
            case 0x76: this.bit_hl(6); break;
            case 0x77: this.bit(6, this.a); break;
            case 0x78: this.bit(7, this.b); break;
            case 0x79: this.bit(7, this.c); break;
            case 0x7A: this.bit(7, this.d); break;
            case 0x7B: this.bit(7, this.e); break;
            case 0x7C: this.bit(7, this.h); break;
            case 0x7D: this.bit(7, this.l); break;
            case 0x7E: this.bit_hl(7); break;
            case 0x7F: this.bit(7, this.a); break;

            // 0x80 - 0xBF: RES b, r
            case 0x80: this.b = this.res(0, this.b); break;
            case 0x81: this.c = this.res(0, this.c); break;
            case 0x82: this.d = this.res(0, this.d); break;
            case 0x83: this.e = this.res(0, this.e); break;
            case 0x84: this.h = this.res(0, this.h); break;
            case 0x85: this.l = this.res(0, this.l); break;
            case 0x86: this.res_hl(0); break;
            case 0x87: this.a = this.res(0, this.a); break;
            case 0x88: this.b = this.res(1, this.b); break;
            case 0x89: this.c = this.res(1, this.c); break;
            case 0x8A: this.d = this.res(1, this.d); break;
            case 0x8B: this.e = this.res(1, this.e); break;
            case 0x8C: this.h = this.res(1, this.h); break;
            case 0x8D: this.l = this.res(1, this.l); break;
            case 0x8E: this.res_hl(1); break;
            case 0x8F: this.a = this.res(1, this.a); break;
            case 0x90: this.b = this.res(2, this.b); break;
            case 0x91: this.c = this.res(2, this.c); break;
            case 0x92: this.d = this.res(2, this.d); break;
            case 0x93: this.e = this.res(2, this.e); break;
            case 0x94: this.h = this.res(2, this.h); break;
            case 0x95: this.l = this.res(2, this.l); break;
            case 0x96: this.res_hl(2); break;
            case 0x97: this.a = this.res(2, this.a); break;
            case 0x98: this.b = this.res(3, this.b); break;
            case 0x99: this.c = this.res(3, this.c); break;
            case 0x9A: this.d = this.res(3, this.d); break;
            case 0x9B: this.e = this.res(3, this.e); break;
            case 0x9C: this.h = this.res(3, this.h); break;
            case 0x9D: this.l = this.res(3, this.l); break;
            case 0x9E: this.res_hl(3); break;
            case 0x9F: this.a = this.res(3, this.a); break;
            case 0xA0: this.b = this.res(4, this.b); break;
            case 0xA1: this.c = this.res(4, this.c); break;
            case 0xA2: this.d = this.res(4, this.d); break;
            case 0xA3: this.e = this.res(4, this.e); break;
            case 0xA4: this.h = this.res(4, this.h); break;
            case 0xA5: this.l = this.res(4, this.l); break;
            case 0xA6: this.res_hl(4); break;
            case 0xA7: this.a = this.res(4, this.a); break;
            case 0xA8: this.b = this.res(5, this.b); break;
            case 0xA9: this.c = this.res(5, this.c); break;
            case 0xAA: this.d = this.res(5, this.d); break;
            case 0xAB: this.e = this.res(5, this.e); break;
            case 0xAC: this.h = this.res(5, this.h); break;
            case 0xAD: this.l = this.res(5, this.l); break;
            case 0xAE: this.res_hl(5); break;
            case 0xAF: this.a = this.res(5, this.a); break;
            case 0xB0: this.b = this.res(6, this.b); break;
            case 0xB1: this.c = this.res(6, this.c); break;
            case 0xB2: this.d = this.res(6, this.d); break;
            case 0xB3: this.e = this.res(6, this.e); break;
            case 0xB4: this.h = this.res(6, this.h); break;
            case 0xB5: this.l = this.res(6, this.l); break;
            case 0xB6: this.res_hl(6); break;
            case 0xB7: this.a = this.res(6, this.a); break;
            case 0xB8: this.b = this.res(7, this.b); break;
            case 0xB9: this.c = this.res(7, this.c); break;
            case 0xBA: this.d = this.res(7, this.d); break;
            case 0xBB: this.e = this.res(7, this.e); break;
            case 0xBC: this.h = this.res(7, this.h); break;
            case 0xBD: this.l = this.res(7, this.l); break;
            case 0xBE: this.res_hl(7); break;
            case 0xBF: this.a = this.res(7, this.a); break;

            // 0xC0 - 0xFF: SET b, r
            case 0xC0: this.b = this.set(0, this.b); break;
            case 0xC1: this.c = this.set(0, this.c); break;
            case 0xC2: this.d = this.set(0, this.d); break;
            case 0xC3: this.e = this.set(0, this.e); break;
            case 0xC4: this.h = this.set(0, this.h); break;
            case 0xC5: this.l = this.set(0, this.l); break;
            case 0xC6: this.set_hl(0); break;
            case 0xC7: this.a = this.set(0, this.a); break;
            case 0xC8: this.b = this.set(1, this.b); break;
            case 0xC9: this.c = this.set(1, this.c); break;
            case 0xCA: this.d = this.set(1, this.d); break;
            case 0xCB: this.e = this.set(1, this.e); break;
            case 0xCC: this.h = this.set(1, this.h); break;
            case 0xCD: this.l = this.set(1, this.l); break;
            case 0xCE: this.set_hl(1); break;
            case 0xCF: this.a = this.set(1, this.a); break;
            case 0xD0: this.b = this.set(2, this.b); break;
            case 0xD1: this.c = this.set(2, this.c); break;
            case 0xD2: this.d = this.set(2, this.d); break;
            case 0xD3: this.e = this.set(2, this.e); break;
            case 0xD4: this.h = this.set(2, this.h); break;
            case 0xD5: this.l = this.set(2, this.l); break;
            case 0xD6: this.set_hl(2); break;
            case 0xD7: this.a = this.set(2, this.a); break;
            case 0xD8: this.b = this.set(3, this.b); break;
            case 0xD9: this.c = this.set(3, this.c); break;
            case 0xDA: this.d = this.set(3, this.d); break;
            case 0xDB: this.e = this.set(3, this.e); break;
            case 0xDC: this.h = this.set(3, this.h); break;
            case 0xDD: this.l = this.set(3, this.l); break;
            case 0xDE: this.set_hl(3); break;
            case 0xDF: this.a = this.set(3, this.a); break;
            case 0xE0: this.b = this.set(4, this.b); break;
            case 0xE1: this.c = this.set(4, this.c); break;
            case 0xE2: this.d = this.set(4, this.d); break;
            case 0xE3: this.e = this.set(4, this.e); break;
            case 0xE4: this.h = this.set(4, this.h); break;
            case 0xE5: this.l = this.set(4, this.l); break;
            case 0xE6: this.set_hl(4); break;
            case 0xE7: this.a = this.set(4, this.a); break;
            case 0xE8: this.b = this.set(5, this.b); break;
            case 0xE9: this.c = this.set(5, this.c); break;
            case 0xEA: this.d = this.set(5, this.d); break;
            case 0xEB: this.e = this.set(5, this.e); break;
            case 0xEC: this.h = this.set(5, this.h); break;
            case 0xED: this.l = this.set(5, this.l); break;
            case 0xEE: this.set_hl(5); break;
            case 0xEF: this.a = this.set(5, this.a); break;
            case 0xF0: this.b = this.set(6, this.b); break;
            case 0xF1: this.c = this.set(6, this.c); break;
            case 0xF2: this.d = this.set(6, this.d); break;
            case 0xF3: this.e = this.set(6, this.e); break;
            case 0xF4: this.h = this.set(6, this.h); break;
            case 0xF5: this.l = this.set(6, this.l); break;
            case 0xF6: this.set_hl(6); break;
            case 0xF7: this.a = this.set(6, this.a); break;
            case 0xF8: this.b = this.set(7, this.b); break;
            case 0xF9: this.c = this.set(7, this.c); break;
            case 0xFA: this.d = this.set(7, this.d); break;
            case 0xFB: this.e = this.set(7, this.e); break;
            case 0xFC: this.h = this.set(7, this.h); break;
            case 0xFD: this.l = this.set(7, this.l); break;
            case 0xFE: this.set_hl(7); break;
            case 0xFF: this.a = this.set(7, this.a); break;
        }
    }

    // Debug: Get CPU state as string
    getStateString() {
        return `PC:${this.pc.toString(16).padStart(4, '0')} ` +
               `SP:${this.sp.toString(16).padStart(4, '0')} ` +
               `AF:${this.af.toString(16).padStart(4, '0')} ` +
               `BC:${this.bc.toString(16).padStart(4, '0')} ` +
               `DE:${this.de.toString(16).padStart(4, '0')} ` +
               `HL:${this.hl.toString(16).padStart(4, '0')} ` +
               `IME:${this.ime ? 1 : 0} ` +
               `Flags:${this.checkFlag(Flags.Zero) ? 'Z' : '-'}` +
               `${this.checkFlag(Flags.AddSub) ? 'N' : '-'}` +
               `${this.checkFlag(Flags.HalfCarry) ? 'H' : '-'}` +
               `${this.checkFlag(Flags.Carry) ? 'C' : '-'}`;
    }

    syncState(s: State) {
        this.cycleCount = s.int(this.cycleCount, Number.MAX_SAFE_INTEGER);
        this.pc = s.int(this.pc, 0xffff);
        this.sp = s.int(this.sp, 0xffff);
        this.a = s.int(this.a);
        this.f = s.int(this.f);
        this.b = s.int(this.b);
        this.c = s.int(this.c);
        this.d = s.int(this.d);
        this.e = s.int(this.e);
        this.h = s.int(this.h);
        this.l = s.int(this.l);
        this.ime = s.flag(this.ime);
        this.eiPending = s.flag(this.eiPending);
        this.halted = s.flag(this.halted);
        this.speedSwitchCycles = s.int(this.speedSwitchCycles, 0x20000);
        this.haltBug = s.flag(this.haltBug);
        this.stopped = s.flag(this.stopped);
        this.prevIrqVector = s.int(this.prevIrqVector);
    }

    // Serialize CPU state for save states
    serialize() {
        return {
            cycleCount: this.cycleCount,
            pc: this.pc,
            sp: this.sp,
            a: this.a,
            f: this.f,
            b: this.b,
            c: this.c,
            d: this.d,
            e: this.e,
            h: this.h,
            l: this.l,
            ime: this.ime,
            eiPending: this.eiPending,
            halted: this.halted,
            speedSwitchCycles: this.speedSwitchCycles,
            haltBug: this.haltBug,
            stopped: this.stopped,
            prevIrqVector: this.prevIrqVector
        };
    }

    // Deserialize CPU state from save state
    deserialize(state: ReturnType<GbCpu['serialize']>) {
        this.cycleCount = state.cycleCount;
        this.pc = state.pc;
        this.sp = state.sp;
        this.a = state.a;
        this.f = state.f;
        this.b = state.b;
        this.c = state.c;
        this.d = state.d;
        this.e = state.e;
        this.h = state.h;
        this.l = state.l;
        this.ime = state.ime;
        this.eiPending = state.eiPending;
        this.halted = state.halted;
        this.speedSwitchCycles = state.speedSwitchCycles ?? 0;
        this.haltBug = state.haltBug;
        this.stopped = state.stopped;
        this.prevIrqVector = state.prevIrqVector;
    }
}

// Export for use in other modules
export { GbCpu, Flags, IrqSource, IrqVector };
