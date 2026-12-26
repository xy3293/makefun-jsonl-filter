import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';

const inFiles = readdirSync(inputDir)
  .filter((name) => name.endsWith('.in'))
  .sort();

if (inFiles.length === 0) {
  throw new Error(`No .in file found in ${inputDir}`);
}

const inName = inFiles[0];
const outName = `${inName.slice(0, -3)}.out`;
const input = readFileSync(join(inputDir, inName));

// Lookup table for valid hex digits (0-9, A-F, a-f) used in \uXXXX escapes.
const HEX_TABLE = new Uint8Array(256);
for (let c = 0x30; c <= 0x39; c++) HEX_TABLE[c] = 1;
for (let c = 0x41; c <= 0x46; c++) HEX_TABLE[c] = 1;
for (let c = 0x61; c <= 0x66; c++) HEX_TABLE[c] = 1;

// Container stack: 0 = object, 1 = array. Reused across lines and grown on demand
// so arbitrarily deep nesting never overflows the JS call stack or allocates JS objects.
let containerStack = new Uint8Array(1024);

function pushContainer(depth, kind) {
  if (depth === containerStack.length) {
    const grown = new Uint8Array(containerStack.length * 2);
    grown.set(containerStack);
    containerStack = grown;
  }
  containerStack[depth] = kind;
  return depth + 1;
}

// Parse an RFC 8259 string with strict RFC 3629 UTF-8 validation.
// Expects buf[pos] === 0x22 ('"'). Returns index after closing '"', or -1 on error.
function parseString(buf, pos, hi) {
  pos++; // skip opening '"'
  while (pos < hi) {
    const b = buf[pos];
    if (b >= 0x20 && b < 0x80) {
      if (b === 0x22) return pos + 1;
      if (b === 0x5c) {
        pos++;
        if (pos >= hi) return -1;
        const esc = buf[pos];
        if (
          esc === 0x22 || // "
          esc === 0x5c || // \
          esc === 0x2f || // /
          esc === 0x62 || // b
          esc === 0x66 || // f
          esc === 0x6e || // n
          esc === 0x72 || // r
          esc === 0x74    // t
        ) {
          pos++;
          continue;
        }
        if (esc === 0x75) { // uXXXX
          if (pos + 4 >= hi) return -1;
          if (
            (HEX_TABLE[buf[pos + 1]] &
              HEX_TABLE[buf[pos + 2]] &
              HEX_TABLE[buf[pos + 3]] &
              HEX_TABLE[buf[pos + 4]]) === 0
          ) {
            return -1;
          }
          pos += 5;
          continue;
        }
        return -1;
      }
      pos++;
    } else if (b < 0x20) {
      return -1; // unescaped control character
    } else if (b >= 0xc2 && b <= 0xdf) {
      if (pos + 1 >= hi || (buf[pos + 1] & 0xc0) !== 0x80) return -1;
      pos += 2;
    } else if (b >= 0xe0 && b <= 0xef) {
      if (pos + 2 >= hi) return -1;
      const b1 = buf[pos + 1];
      const b2 = buf[pos + 2];
      if ((b2 & 0xc0) !== 0x80) return -1;
      if (b === 0xe0) {
        if (b1 < 0xa0 || b1 > 0xbf) return -1;
      } else if (b === 0xed) {
        if (b1 < 0x80 || b1 > 0x9f) return -1;
      } else if ((b1 & 0xc0) !== 0x80) {
        return -1;
      }
      pos += 3;
    } else if (b >= 0xf0 && b <= 0xf4) {
      if (pos + 3 >= hi) return -1;
      const b1 = buf[pos + 1];
      const b2 = buf[pos + 2];
      const b3 = buf[pos + 3];
      if ((b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return -1;
      if (b === 0xf0) {
        if (b1 < 0x90 || b1 > 0xbf) return -1;
      } else if (b === 0xf4) {
        if (b1 < 0x80 || b1 > 0x8f) return -1;
      } else if ((b1 & 0xc0) !== 0x80) {
        return -1;
      }
      pos += 4;
    } else {
      return -1;
    }
  }
  return -1;
}

// Parse an RFC 8259 number. Returns index after number, or -1 on error.
function parseNumber(buf, pos, hi) {
  if (buf[pos] === 0x2d) {
    pos++;
    if (pos >= hi) return -1;
  }
  const first = buf[pos];
  if (first === 0x30) {
    pos++;
  } else if (first >= 0x31 && first <= 0x39) {
    pos++;
    while (pos < hi && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
  } else {
    return -1;
  }

  if (pos < hi && buf[pos] === 0x2e) {
    pos++;
    if (pos >= hi || buf[pos] < 0x30 || buf[pos] > 0x39) return -1;
    pos++;
    while (pos < hi && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
  }

  if (pos < hi && (buf[pos] === 0x65 || buf[pos] === 0x45)) {
    pos++;
    if (pos < hi && (buf[pos] === 0x2b || buf[pos] === 0x2d)) pos++;
    if (pos >= hi || buf[pos] < 0x30 || buf[pos] > 0x39) return -1;
    pos++;
    while (pos < hi && buf[pos] >= 0x30 && buf[pos] <= 0x39) pos++;
  }

  return pos;
}

const EXPECT_OBJ_KEY_OR_END = 0;
const EXPECT_OBJ_KEY = 1;
const EXPECT_ARR_VAL_OR_END = 2;
const EXPECT_VALUE = 3;
const AFTER_VALUE = 4;

// Iterative byte-level RFC 8259 validator requiring a single top-level JSON object.
function isValidJsonObjectLine(buf, start, end) {
  let pos = start;
  let hi = end;

  // Trim RFC 8259 whitespace (0x0A cannot occur within a \n-split line).
  while (pos < hi) {
    const b = buf[pos];
    if (b === 0x20 || b === 0x09 || b === 0x0d) pos++;
    else break;
  }
  while (hi > pos) {
    const b = buf[hi - 1];
    if (b === 0x20 || b === 0x09 || b === 0x0d) hi--;
    else break;
  }

  // Top-level value must start with '{' and end with '}'.
  if (hi - pos < 2 || buf[pos] !== 0x7b || buf[hi - 1] !== 0x7d) {
    return false;
  }

  pos++; // consume top-level '{'
  let depth = pushContainer(0, 0);
  let state = EXPECT_OBJ_KEY_OR_END;

  while (true) {
    if (state === AFTER_VALUE) {
      if (depth === 0) {
        return pos === hi;
      }
      while (pos < hi) {
        const b = buf[pos];
        if (b === 0x20 || b === 0x09 || b === 0x0d) pos++;
        else break;
      }
      if (pos >= hi) return false;

      const b = buf[pos];
      const container = containerStack[depth - 1];
      if (b === 0x2c) { // ','
        pos++;
        state = container === 0 ? EXPECT_OBJ_KEY : EXPECT_VALUE;
      } else if (container === 0) {
        if (b !== 0x7d) return false; // '}'
        pos++;
        depth--;
      } else {
        if (b !== 0x5d) return false; // ']'
        pos++;
        depth--;
      }
      continue;
    }

    // Skip RFC 8259 whitespace before next token.
    while (pos < hi) {
      const b = buf[pos];
      if (b === 0x20 || b === 0x09 || b === 0x0d) pos++;
      else break;
    }
    if (pos >= hi) return false;

    if (state === EXPECT_OBJ_KEY_OR_END) {
      if (buf[pos] === 0x7d) { // '}'
        pos++;
        depth--;
        state = AFTER_VALUE;
        continue;
      }
      if (buf[pos] !== 0x22) return false;
      pos = parseString(buf, pos, hi);
      if (pos === -1) return false;
      while (pos < hi) {
        const b = buf[pos];
        if (b === 0x20 || b === 0x09 || b === 0x0d) pos++;
        else break;
      }
      if (pos >= hi || buf[pos] !== 0x3a) return false; // ':'
      pos++;
      state = EXPECT_VALUE;
      continue;
    }

    if (state === EXPECT_OBJ_KEY) {
      if (buf[pos] !== 0x22) return false;
      pos = parseString(buf, pos, hi);
      if (pos === -1) return false;
      while (pos < hi) {
        const b = buf[pos];
        if (b === 0x20 || b === 0x09 || b === 0x0d) pos++;
        else break;
      }
      if (pos >= hi || buf[pos] !== 0x3a) return false; // ':'
      pos++;
      state = EXPECT_VALUE;
      continue;
    }

    if (state === EXPECT_ARR_VAL_OR_END) {
      if (buf[pos] === 0x5d) { // ']'
        pos++;
        depth--;
        state = AFTER_VALUE;
        continue;
      }
      // Fall through to parse array element value.
    }

    // EXPECT_VALUE
    const b = buf[pos];
    if (b === 0x22) { // '"'
      pos = parseString(buf, pos, hi);
      if (pos === -1) return false;
      state = AFTER_VALUE;
    } else if (b === 0x7b) { // '{'
      pos++;
      depth = pushContainer(depth, 0);
      state = EXPECT_OBJ_KEY_OR_END;
    } else if (b === 0x5b) { // '['
      pos++;
      depth = pushContainer(depth, 1);
      state = EXPECT_ARR_VAL_OR_END;
    } else if (b === 0x2d || (b >= 0x30 && b <= 0x39)) {
      pos = parseNumber(buf, pos, hi);
      if (pos === -1) return false;
      state = AFTER_VALUE;
    } else if (b === 0x74) { // true
      if (
        pos + 4 > hi ||
        buf[pos + 1] !== 0x72 ||
        buf[pos + 2] !== 0x75 ||
        buf[pos + 3] !== 0x65
      ) {
        return false;
      }
      pos += 4;
      state = AFTER_VALUE;
    } else if (b === 0x66) { // false
      if (
        pos + 5 > hi ||
        buf[pos + 1] !== 0x61 ||
        buf[pos + 2] !== 0x6c ||
        buf[pos + 3] !== 0x73 ||
        buf[pos + 4] !== 0x65
      ) {
        return false;
      }
      pos += 5;
      state = AFTER_VALUE;
    } else if (b === 0x6e) { // null
      if (
        pos + 4 > hi ||
        buf[pos + 1] !== 0x75 ||
        buf[pos + 2] !== 0x6c ||
        buf[pos + 3] !== 0x6c
      ) {
        return false;
      }
      pos += 4;
      state = AFTER_VALUE;
    } else {
      return false;
    }
  }
}

const len = input.length;
const outBuf = len > 0 ? Buffer.allocUnsafe(len + 1) : Buffer.alloc(0);
let outPos = 0;
let lineStart = 0;

while (lineStart < len) {
  const nlIdx = input.indexOf(0x0a, lineStart);
  const lineEnd = nlIdx === -1 ? len : nlIdx;

  if (lineEnd > lineStart && isValidJsonObjectLine(input, lineStart, lineEnd)) {
    input.copy(outBuf, outPos, lineStart, lineEnd);
    outPos += lineEnd - lineStart;
    outBuf[outPos++] = 0x0a;
  }

  lineStart = nlIdx === -1 ? len : nlIdx + 1;
}

mkdirSync(outputDir, { recursive: true });
writeFileSync(join(outputDir, outName), outBuf.subarray(0, outPos));
