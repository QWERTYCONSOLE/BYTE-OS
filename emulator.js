/*
 * ByteOS Intel 8080 emulator
 * Copyright (c) 2026 ByteOS project
 *
 * A 16-bit 8080 address space with configurable installed RAM.
 * This implements the documented Intel 8080 instruction set.
 */

export class Memory {
  constructor(installedBytes = 256) {
    if (!Number.isInteger(installedBytes) || installedBytes < 1 || installedBytes > 65536) {
      throw new RangeError("Installed RAM must be between 1 and 65536 bytes.");
    }
    this.size = installedBytes;
    this.bytes = new Uint8Array(installedBytes);
  }

  check(address) {
    address &= 0xFFFF;
    if (address >= this.size) {
      throw new RangeError(
        `Uninstalled memory access at ${address.toString(16).padStart(4, "0").toUpperCase()}`
      );
    }
    return address;
  }

  read(address) {
    return this.bytes[this.check(address)];
  }

  write(address, value) {
    this.bytes[this.check(address)] = value & 0xFF;
  }

  readWord(address) {
    const lo = this.read(address);
    const hi = this.read((address + 1) & 0xFFFF);
    return lo | (hi << 8);
  }

  writeWord(address, value) {
    this.write(address, value & 0xFF);
    this.write((address + 1) & 0xFFFF, value >>> 8);
  }

  clear() {
    this.bytes.fill(0);
  }

  load(data, offset = 0) {
    if (offset < 0 || offset + data.length > this.size) {
      throw new RangeError("Program does not fit in installed RAM.");
    }
    this.bytes.set(data, offset);
  }
}

const parity = value => {
  value &= 0xFF;
  let ones = 0;
  for (let n = value; n; n &= n - 1) ones++;
  return (ones & 1) === 0;
};

export class Intel8080 {
  constructor(memory, options = {}) {
    if (!(memory instanceof Memory)) throw new TypeError("Intel8080 requires a Memory instance.");
    this.memory = memory;
    this.input = options.input || (() => 0);
    this.output = options.output || (() => {});
    this.onHalt = options.onHalt || (() => {});
    this.reset();
  }

  reset() {
    this.a = this.b = this.c = this.d = this.e = this.h = this.l = 0;
    this.pc = 0;
    this.sp = this.memory.size; // Stack grows downward; one-past-RAM is a valid initial SP.
    this.flags = { z: 0, s: 0, p: 0, cy: 0, ac: 0 };
    this.halted = false;
    this.interruptsEnabled = false;
    this.instructions = 0;
    this.cycles = 0;
  }

  getPair(code) {
    switch (code & 3) {
      case 0: return (this.b << 8) | this.c;
      case 1: return (this.d << 8) | this.e;
      case 2: return (this.h << 8) | this.l;
      default: return this.sp;
    }
  }

  setPair(code, value) {
    value &= 0xFFFF;
    switch (code & 3) {
      case 0: this.b = value >>> 8; this.c = value & 255; break;
      case 1: this.d = value >>> 8; this.e = value & 255; break;
      case 2: this.h = value >>> 8; this.l = value & 255; break;
      default: this.sp = value; break;
    }
  }

  getReg(code) {
    switch (code & 7) {
      case 0: return this.b;
      case 1: return this.c;
      case 2: return this.d;
      case 3: return this.e;
      case 4: return this.h;
      case 5: return this.l;
      case 6: return this.memory.read((this.h << 8) | this.l);
      default: return this.a;
    }
  }

  setReg(code, value) {
    value &= 255;
    switch (code & 7) {
      case 0: this.b = value; break;
      case 1: this.c = value; break;
      case 2: this.d = value; break;
      case 3: this.e = value; break;
      case 4: this.h = value; break;
      case 5: this.l = value; break;
      case 6: this.memory.write((this.h << 8) | this.l, value); break;
      default: this.a = value; break;
    }
  }

  fetch8() {
    const value = this.memory.read(this.pc);
    this.pc = (this.pc + 1) & 0xFFFF;
    return value;
  }

  fetch16() {
    const lo = this.fetch8();
    return lo | (this.fetch8() << 8);
  }

  setSZP(value) {
    value &= 255;
    this.flags.z = value === 0 ? 1 : 0;
    this.flags.s = (value >>> 7) & 1;
    this.flags.p = parity(value) ? 1 : 0;
  }

  packFlags() {
    const f = this.flags;
    return 0x02 | (f.s << 7) | (f.z << 6) | (f.ac << 4) |
      (f.p << 2) | (f.cy);
  }

  unpackFlags(value) {
    this.flags.s = (value >>> 7) & 1;
    this.flags.z = (value >>> 6) & 1;
    this.flags.ac = (value >>> 4) & 1;
    this.flags.p = (value >>> 2) & 1;
    this.flags.cy = value & 1;
  }

  condition(code) {
    switch (code & 7) {
      case 0: return this.flags.z === 0;  // NZ
      case 1: return this.flags.z === 1;  // Z
      case 2: return this.flags.cy === 0; // NC
      case 3: return this.flags.cy === 1; // C
      case 4: return this.flags.p === 0;  // PO
      case 5: return this.flags.p === 1;  // PE
      case 6: return this.flags.s === 0;  // P
      default: return this.flags.s === 1; // M
    }
  }

  push(value) {
    this.sp = (this.sp - 1) & 0xFFFF;
    this.memory.write(this.sp, (value >>> 8) & 255);
    this.sp = (this.sp - 1) & 0xFFFF;
    this.memory.write(this.sp, value & 255);
  }

  pop() {
    const lo = this.memory.read(this.sp);
    this.sp = (this.sp + 1) & 0xFFFF;
    const hi = this.memory.read(this.sp);
    this.sp = (this.sp + 1) & 0xFFFF;
    return lo | (hi << 8);
  }

  add(value, withCarry = false) {
    const carry = withCarry ? this.flags.cy : 0;
    const result = this.a + (value & 255) + carry;
    this.flags.ac = (((this.a & 15) + (value & 15) + carry) > 15) ? 1 : 0;
    this.flags.cy = result > 255 ? 1 : 0;
    this.a = result & 255;
    this.setSZP(this.a);
  }

  subtract(value, withBorrow = false, store = true) {
    const borrow = withBorrow ? this.flags.cy : 0;
    const result = this.a - (value & 255) - borrow;
    const out = result & 255;
    this.flags.ac = ((this.a & 15) - (value & 15) - borrow) < 0 ? 1 : 0;
    this.flags.cy = result < 0 ? 1 : 0;
    this.setSZP(out);
    if (store) this.a = out;
  }

  logic(kind, value) {
    value &= 255;
    if (kind === 4) { // ANA
      this.a &= value;
      this.flags.cy = 0;
      this.flags.ac = 1;
    } else if (kind === 5) { // XRA
      this.a ^= value;
      this.flags.cy = 0;
      this.flags.ac = 0;
    } else { // ORA
      this.a |= value;
      this.flags.cy = 0;
      this.flags.ac = 0;
    }
    this.a &= 255;
    this.setSZP(this.a);
  }

  alu(operation, value) {
    switch (operation & 7) {
      case 0: this.add(value); break;                 // ADD
      case 1: this.add(value, true); break;           // ADC
      case 2: this.subtract(value); break;            // SUB
      case 3: this.subtract(value, true); break;      // SBB
      case 4: this.logic(4, value); break;            // ANA
      case 5: this.logic(5, value); break;            // XRA
      case 6: this.logic(6, value); break;            // ORA
      case 7: this.subtract(value, false, false); break; // CMP
    }
  }

  step() {
    if (this.halted) return 0;

    const op = this.fetch8();
    let cycles = 4;

    // MOV r,r and HLT
    if (op >= 0x40 && op <= 0x7F) {
      if (op === 0x76) {
        this.halted = true;
        this.onHalt();
        cycles = 7;
      } else {
        const dst = (op >>> 3) & 7;
        const src = op & 7;
        this.setReg(dst, this.getReg(src));
        cycles = (dst === 6 || src === 6) ? 7 : 5;
      }
    }
    // Register/memory ALU group
    else if (op >= 0x80 && op <= 0xBF) {
      const src = op & 7;
      this.alu((op >>> 3) & 7, this.getReg(src));
      cycles = src === 6 ? 7 : 4;
    }
    // LXI rp,d16
    else if ((op & 0xCF) === 0x01) {
      this.setPair((op >>> 4) & 3, this.fetch16());
      cycles = 10;
    }
    // INX rp
    else if ((op & 0xCF) === 0x03) {
      const p = (op >>> 4) & 3;
      this.setPair(p, this.getPair(p) + 1);
      cycles = 5;
    }
    // DCX rp
    else if ((op & 0xCF) === 0x0B) {
      const p = (op >>> 4) & 3;
      this.setPair(p, this.getPair(p) - 1);
      cycles = 5;
    }
    // DAD rp
    else if ((op & 0xCF) === 0x09) {
      const result = ((this.h << 8) | this.l) + this.getPair((op >>> 4) & 3);
      this.h = (result >>> 8) & 255;
      this.l = result & 255;
      this.flags.cy = result > 0xFFFF ? 1 : 0;
      cycles = 10;
    }
    // INR r
    else if ((op & 0xC7) === 0x04) {
      const r = (op >>> 3) & 7;
      const oldCarry = this.flags.cy;
      const old = this.getReg(r);
      const value = (old + 1) & 255;
      this.flags.ac = ((old & 15) === 15) ? 1 : 0;
      this.setSZP(value);
      this.flags.cy = oldCarry;
      this.setReg(r, value);
      cycles = r === 6 ? 10 : 5;
    }
    // DCR r
    else if ((op & 0xC7) === 0x05) {
      const r = (op >>> 3) & 7;
      const oldCarry = this.flags.cy;
      const old = this.getReg(r);
      const value = (old - 1) & 255;
      this.flags.ac = ((old & 15) === 0) ? 1 : 0;
      this.setSZP(value);
      this.flags.cy = oldCarry;
      this.setReg(r, value);
      cycles = r === 6 ? 10 : 5;
    }
    // MVI r,d8
    else if ((op & 0xC7) === 0x06) {
      const r = (op >>> 3) & 7;
      this.setReg(r, this.fetch8());
      cycles = r === 6 ? 10 : 7;
    }
    // Conditional RET
    else if ((op & 0xC7) === 0xC0) {
      if (this.condition((op >>> 3) & 7)) {
        this.pc = this.pop();
        cycles = 11;
      } else cycles = 5;
    }
    // Conditional JMP
    else if ((op & 0xC7) === 0xC2) {
      const address = this.fetch16();
      if (this.condition((op >>> 3) & 7)) this.pc = address;
      cycles = 10;
    }
    // Conditional CALL
    else if ((op & 0xC7) === 0xC4) {
      const address = this.fetch16();
      if (this.condition((op >>> 3) & 7)) {
        this.push(this.pc);
        this.pc = address;
        cycles = 17;
      } else cycles = 11;
    }
    // RST n
    else if ((op & 0xC7) === 0xC7) {
      this.push(this.pc);
      this.pc = op & 0x38;
      cycles = 11;
    }
    // POP rp / PSW
    else if ((op & 0xCF) === 0xC1) {
      const p = (op >>> 4) & 3;
      const value = this.pop();
      if (p === 3) {
        this.a = value >>> 8;
        this.unpackFlags(value & 255);
      } else this.setPair(p, value);
      cycles = 10;
    }
    // PUSH rp / PSW
    else if ((op & 0xCF) === 0xC5) {
      const p = (op >>> 4) & 3;
      const value = p === 3 ? ((this.a << 8) | this.packFlags()) : this.getPair(p);
      this.push(value);
      cycles = 11;
    }
    // Immediate ALU
    else if ((op & 0xC7) === 0xC6) {
      this.alu((op >>> 3) & 7, this.fetch8());
      cycles = 7;
    }
    else {
      switch (op) {
        case 0x00: cycles = 4; break; // NOP
        case 0x02: this.memory.write((this.b << 8) | this.c, this.a); cycles = 7; break; // STAX B
        case 0x12: this.memory.write((this.d << 8) | this.e, this.a); cycles = 7; break; // STAX D
        case 0x0A: this.a = this.memory.read((this.b << 8) | this.c); cycles = 7; break; // LDAX B
        case 0x1A: this.a = this.memory.read((this.d << 8) | this.e); cycles = 7; break; // LDAX D
        case 0x07: { const bit = this.a >>> 7; this.a = ((this.a << 1) | bit) & 255; this.flags.cy = bit; cycles = 4; break; } // RLC
        case 0x0F: { const bit = this.a & 1; this.a = (this.a >>> 1) | (bit << 7); this.flags.cy = bit; cycles = 4; break; } // RRC
        case 0x17: { const bit = this.a >>> 7; this.a = ((this.a << 1) | this.flags.cy) & 255; this.flags.cy = bit; cycles = 4; break; } // RAL
        case 0x1F: { const bit = this.a & 1; this.a = (this.a >>> 1) | (this.flags.cy << 7); this.flags.cy = bit; cycles = 4; break; } // RAR
        case 0x22: { const a = this.fetch16(); this.memory.writeWord(a, (this.h << 8) | this.l); cycles = 16; break; } // SHLD
        case 0x2A: { const a = this.fetch16(); const v = this.memory.readWord(a); this.h = v >>> 8; this.l = v & 255; cycles = 16; break; } // LHLD
        case 0x32: { const a = this.fetch16(); this.memory.write(a, this.a); cycles = 13; break; } // STA
        case 0x3A: { const a = this.fetch16(); this.a = this.memory.read(a); cycles = 13; break; } // LDA
        case 0x27: { // DAA
          let correction = 0;
          const old = this.a;
          if ((old & 15) > 9 || this.flags.ac) correction |= 0x06;
          if (old > 0x99 || this.flags.cy) correction |= 0x60;
          const result = old + correction;
          this.flags.ac = (((old & 15) + (correction & 15)) > 15) ? 1 : 0;
          if (result > 255) this.flags.cy = 1;
          this.a = result & 255;
          this.setSZP(this.a);
          cycles = 4;
          break;
        }
        case 0x2F: this.a ^= 255; cycles = 4; break; // CMA
        case 0x37: this.flags.cy = 1; cycles = 4; break; // STC
        case 0x3F: this.flags.cy ^= 1; cycles = 4; break; // CMC
        case 0xC3: this.pc = this.fetch16(); cycles = 10; break; // JMP
        case 0xC9: this.pc = this.pop(); cycles = 10; break; // RET
        case 0xCD: { const a = this.fetch16(); this.push(this.pc); this.pc = a; cycles = 17; break; } // CALL
        case 0xD3: { const port = this.fetch8(); this.output(port, this.a); cycles = 10; break; } // OUT
        case 0xDB: { const port = this.fetch8(); this.a = this.input(port) & 255; cycles = 10; break; } // IN
        case 0xE3: { // XTHL
          const lo = this.memory.read(this.sp);
          const hi = this.memory.read((this.sp + 1) & 0xFFFF);
          this.memory.write(this.sp, this.l);
          this.memory.write((this.sp + 1) & 0xFFFF, this.h);
          this.l = lo; this.h = hi; cycles = 18; break;
        }
        case 0xE9: this.pc = (this.h << 8) | this.l; cycles = 5; break; // PCHL
        case 0xEB: { const d = this.d, e = this.e; this.d = this.h; this.e = this.l; this.h = d; this.l = e; cycles = 4; break; } // XCHG
        case 0xF3: this.interruptsEnabled = false; cycles = 4; break; // DI
        case 0xF9: this.sp = (this.h << 8) | this.l; cycles = 5; break; // SPHL
        case 0xFB: this.interruptsEnabled = true; cycles = 4; break; // EI
        default:
          throw new Error(`Invalid/unsupported opcode ${op.toString(16).padStart(2, "0").toUpperCase()} at ${(this.pc - 1).toString(16).padStart(4, "0").toUpperCase()}`);
      }
    }

    this.instructions++;
    this.cycles += cycles;
    return cycles;
  }

  run(maxInstructions = 10000) {
    let executed = 0;
    while (!this.halted && executed < maxInstructions) {
      this.step();
      executed++;
    }
    return executed;
  }

  snapshot() {
    return {
      a: this.a, b: this.b, c: this.c, d: this.d, e: this.e, h: this.h, l: this.l,
      pc: this.pc, sp: this.sp, flags: { ...this.flags }, halted: this.halted,
      instructions: this.instructions, cycles: this.cycles
    };
  }
}
