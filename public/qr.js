// Compact zero-dependency ISO-18004 QR Code SVG generator (Byte mode, ECC Level L, Versions 1..12)
const EC_CODEWORDS_L = [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24];
const NUM_BLOCKS_L = [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4];
const TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346, 404, 466];
const ALIGN_POS = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58],
];

function gfMul(x, y) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >> 7) * 0x11d);
    if ((y >> i) & 1) z ^= x;
  }
  return z;
}

function rsDivisor(deg) {
  const res = new Uint8Array(deg);
  res[deg - 1] = 1;
  let root = 1;
  for (let i = 0; i < deg; i++) {
    for (let j = 0; j < deg; j++) {
      res[j] = gfMul(res[j], root);
      if (j + 1 < deg) res[j] ^= res[j + 1];
    }
    root = gfMul(root, 0x02);
  }
  return res;
}

function rsRemainder(data, ecLen) {
  const div = rsDivisor(ecLen);
  const res = new Uint8Array(ecLen);
  for (const b of data) {
    const factor = b ^ res[0];
    res.copyWithin(0, 1);
    res[ecLen - 1] = 0;
    for (let i = 0; i < ecLen; i++) res[i] ^= gfMul(div[i], factor);
  }
  return res;
}

function pushBits(bits, val, len) {
  for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
}

export function renderQrSvg(text, sizePx = 200) {
  const bytes = new TextEncoder().encode(String(text || ''));
  let ver = 1;
  while (ver <= 12) {
    const capBytes = TOTAL_CODEWORDS[ver] - EC_CODEWORDS_L[ver] * NUM_BLOCKS_L[ver];
    const headerBits = 4 + (ver >= 10 ? 16 : 8);
    if (headerBits + bytes.length * 8 <= capBytes * 8) break;
    ver++;
  }
  if (ver > 12) throw new Error('Share URL too long for QR code');

  const dataBytesCap = TOTAL_CODEWORDS[ver] - EC_CODEWORDS_L[ver] * NUM_BLOCKS_L[ver];
  const bits = [];
  pushBits(bits, 0b0100, 4); // Byte mode
  pushBits(bits, bytes.length, ver >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(bits, b, 8);
  pushBits(bits, 0, Math.min(4, dataBytesCap * 8 - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  for (let pad = 0; bits.length < dataBytesCap * 8; pad++) {
    pushBits(bits, pad % 2 === 0 ? 0xec : 0x11, 8);
  }

  const dataCw = new Uint8Array(dataBytesCap);
  for (let i = 0; i < dataBytesCap; i++) {
    let v = 0;
    for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
    dataCw[i] = v;
  }

  const numBlocks = NUM_BLOCKS_L[ver];
  const ecPerBlock = EC_CODEWORDS_L[ver];
  const shortLen = Math.floor(dataBytesCap / numBlocks);
  const numShort = numBlocks - (dataBytesCap % numBlocks);
  const blocks = [];
  const eccs = [];
  let off = 0;
  for (let i = 0; i < numBlocks; i++) {
    const len = shortLen + (i >= numShort ? 1 : 0);
    const blk = dataCw.slice(off, off + len);
    off += len;
    blocks.push(blk);
    eccs.push(rsRemainder(blk, ecPerBlock));
  }

  const allCw = [];
  for (let col = 0; col <= shortLen; col++) {
    for (let i = 0; i < numBlocks; i++) if (col < blocks[i].length) allCw.push(blocks[i][col]);
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (let i = 0; i < numBlocks; i++) allCw.push(eccs[i][col]);
  }

  const n = ver * 4 + 17;
  const mod = Array.from({ length: n }, () => new Int8Array(n)); // 0=unset, 1=white, 2=black, negative/fixed masked
  const isFn = Array.from({ length: n }, () => new Uint8Array(n));

  const setFn = (r, c, dark) => {
    if (r >= 0 && r < n && c >= 0 && c < n) {
      mod[r][c] = dark ? 1 : 0;
      isFn[r][c] = 1;
    }
  };
  const drawFinder = (r, c) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3));
        setFn(r + dr, c + dc, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, n - 7);
  drawFinder(n - 7, 0);

  const ap = ALIGN_POS[ver];
  for (let i = 0; i < ap.length; i++) {
    for (let j = 0; j < ap.length; j++) {
      if ((i === 0 && j === 0) || (i === 0 && j === ap.length - 1) || (i === ap.length - 1 && j === 0)) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) setFn(ap[i] + dr, ap[j] + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1);
      }
    }
  }
  for (let i = 0; i < n; i++) {
    if (!isFn[6][i]) setFn(6, i, i % 2 === 0);
    if (!isFn[i][6]) setFn(i, 6, i % 2 === 0);
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) { setFn(8, i, 0); setFn(i, 8, 0); }
    if (i < 8) setFn(8, n - 1 - i, 0);
    if (i < 7) setFn(n - 1 - i, 8, 0);
  }
  setFn(n - 8, 8, 1);

  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >> 11) * 0x1f25);
    const vBits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = (vBits >> i) & 1;
      const a = n - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  // Place data bits cleanly + fixed mask pattern 0 ((r + c) % 2 === 0)
  const mask = 0;
  let bitIdx = 0;
  for (let right = n - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < n; vert++) {
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? n - 1 - vert : vert;
        if (!isFn[r][c]) {
          let dark = bitIdx < allCw.length * 8 ? ((allCw[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1) === 1 : false;
          if ((r + c) % 2 === 0) dark = !dark;
          mod[r][c] = dark ? 1 : 0;
          bitIdx++;
        }
      }
    }
  }

  // Write format info (ECC L = 0b01, mask = 0 -> data 0b01000)
  // Top-left vertical (col 8, row 0..8) = bits 0..7; horizontal (row 8, col 7..0) = bits 8..14
  const fmtData = (0b01 << 3) | mask;
  let fmtRem = fmtData;
  for (let i = 0; i < 10; i++) fmtRem = (fmtRem << 1) ^ ((fmtRem >> 9) * 0x537);
  const fmtBits = ((fmtData << 10) | fmtRem) ^ 0x5412;
  for (let i = 0; i <= 5; i++) setFn(i, 8, (fmtBits >> i) & 1);
  setFn(7, 8, (fmtBits >> 6) & 1);
  setFn(8, 8, (fmtBits >> 7) & 1);
  setFn(8, 7, (fmtBits >> 8) & 1);
  for (let i = 9; i < 15; i++) setFn(8, 14 - i, (fmtBits >> i) & 1);
  // Copy 2: right horizontal (row 8) = bits 0..7, bottom vertical (col 8) = bits 8..14
  for (let i = 0; i < 8; i++) setFn(8, n - 1 - i, (fmtBits >> i) & 1);
  for (let i = 8; i < 15; i++) setFn(n - 15 + i, 8, (fmtBits >> i) & 1);
  setFn(n - 8, 8, 1);

  const quiet = 4;
  const total = n + quiet * 2;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (mod[r][c]) d += `M${c + quiet},${r + quiet}h1v1h-1z`;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${sizePx}" height="${sizePx}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#0f1b2d"/></svg>`;
}
