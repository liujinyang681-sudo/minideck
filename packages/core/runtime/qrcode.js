/**
 * 零外部依赖标准 QR Code (ISO/IEC 18004, ECC-L, Byte Mode, Version 1-6) SVG 生成器。
 * 离线即可将局域网预览 URL 渲染为可被手机相机/微信直接扫描的矢量 SVG 二维码。
 */
(function (root) {
  // Version 1..6 (ECC-L): [totalCodewords, ecCodewordsPerBlock, numBlocks, alignPositions]
  var VERSIONS = [
    null,
    [26, 7, 1, []],
    [44, 10, 1, [6, 18]],
    [70, 15, 1, [6, 22]],
    [100, 20, 1, [6, 26]],
    [134, 26, 1, [6, 30]],
    [172, 18, 2, [6, 34]],
  ];

  // GF(256) 指数/对数表（多项式 0x11D）
  var EXP = new Uint8Array(512);
  var LOG = new Uint8Array(256);
  (function initGF() {
    var x = 1;
    for (var i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function rsGenerator(degree) {
    var poly = [1];
    for (var i = 0; i < degree; i++) {
      var next = new Array(poly.length + 1).fill(0);
      var factor = EXP[i];
      for (var j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }

  function rsCompute(data, ecCount) {
    var gen = rsGenerator(ecCount);
    var msg = data.slice().concat(new Array(ecCount).fill(0));
    for (var i = 0; i < data.length; i++) {
      var coef = msg[i];
      if (coef !== 0) {
        for (var j = 0; j < gen.length; j++) {
          msg[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return msg.slice(data.length);
  }

  function encodeUtf8Bytes(str) {
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var code = str.charCodeAt(i);
      if (code < 0x80) bytes.push(code);
      else if (code < 0x800) {
        bytes.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
      } else {
        bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
      }
    }
    return bytes;
  }

  function chooseVersion(byteLen) {
    for (var v = 1; v < VERSIONS.length; v++) {
      var info = VERSIONS[v];
      var dataBytes = info[0] - info[1] * info[2];
      // Byte mode header (4 bits mode + 8 bits len) = 12 bits + 4 bits terminator = 2 bytes overhead
      if (byteLen + 2 <= dataBytes) return v;
    }
    return VERSIONS.length - 1;
  }

  function buildCodewords(bytes, version) {
    var info = VERSIONS[version];
    var totalCW = info[0];
    var ecPerBlock = info[1];
    var numBlocks = info[2];
    var dataCWCount = totalCW - ecPerBlock * numBlocks;

    var bits = [];
    function pushBits(val, len) {
      for (var i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    }

    pushBits(0b0100, 4); // Byte mode
    pushBits(Math.min(bytes.length, dataCWCount - 2), 8);
    var usableLen = Math.min(bytes.length, dataCWCount - 2);
    for (var i = 0; i < usableLen; i++) pushBits(bytes[i], 8);

    // 终止符与字节对齐
    for (var t = 0; t < 4 && bits.length < dataCWCount * 8; t++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    var dataCW = [];
    for (var b = 0; b < bits.length; b += 8) {
      var byteVal = 0;
      for (var k = 0; k < 8; k++) byteVal = (byteVal << 1) | bits[b + k];
      dataCW.push(byteVal);
    }
    var padBytes = [0xec, 0x11];
    var pi = 0;
    while (dataCW.length < dataCWCount) {
      dataCW.push(padBytes[pi % 2]);
      pi++;
    }

    // 分块计算纠错码并交错输出
    var blockSize = Math.floor(dataCWCount / numBlocks);
    var dataBlocks = [];
    var ecBlocks = [];
    for (var bi = 0; bi < numBlocks; bi++) {
      var slice = dataCW.slice(bi * blockSize, (bi + 1) * blockSize);
      dataBlocks.push(slice);
      ecBlocks.push(rsCompute(slice, ecPerBlock));
    }

    var finalCW = [];
    for (var di = 0; di < blockSize; di++) {
      for (var bn = 0; bn < numBlocks; bn++) finalCW.push(dataBlocks[bn][di]);
    }
    for (var ei = 0; ei < ecPerBlock; ei++) {
      for (var bn2 = 0; bn2 < numBlocks; bn2++) finalCW.push(ecBlocks[bn2][ei]);
    }
    return finalCW;
  }

  function createQrMatrix(text) {
    var bytes = encodeUtf8Bytes(String(text || ''));
    var version = chooseVersion(bytes.length);
    var size = version * 4 + 17;
    var modules = Array.from({ length: size }, function () { return new Int8Array(size); });
    var isFunc = Array.from({ length: size }, function () { return new Uint8Array(size); });

    function setFunc(r, c, dark) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      modules[r][c] = dark ? 1 : 0;
      isFunc[r][c] = 1;
    }

    function drawFinder(r0, c0) {
      for (var dr = -1; dr <= 7; dr++) {
        for (var dc = -1; dc <= 7; dc++) {
          var rr = r0 + dr;
          var cc = c0 + dc;
          if (rr < 0 || cc < 0 || rr >= size || cc >= size) continue;
          var inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          var dark =
            inBox &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFunc(rr, cc, dark);
        }
      }
    }

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // 定位对齐图形
    var aligns = VERSIONS[version][3];
    for (var ai = 0; ai < aligns.length; ai++) {
      for (var aj = 0; aj < aligns.length; aj++) {
        var ar = aligns[ai];
        var ac = aligns[aj];
        if (isFunc[ar][ac]) continue;
        for (var dr = -2; dr <= 2; dr++) {
          for (var dc = -2; dc <= 2; dc++) {
            var d = Math.max(Math.abs(dr), Math.abs(dc));
            setFunc(ar + dr, ac + dc, d !== 1);
          }
        }
      }
    }

    // 时序图形与暗模块
    for (var i = 8; i < size - 8; i++) {
      if (!isFunc[6][i]) setFunc(6, i, i % 2 === 0);
      if (!isFunc[i][6]) setFunc(i, 6, i % 2 === 0);
    }
    setFunc(size - 8, 8, true);

    // 预留格式信息位
    for (var fi = 0; fi < 9; fi++) {
      if (!isFunc[8][fi]) setFunc(8, fi, false);
      if (!isFunc[fi][8]) setFunc(fi, 8, false);
    }
    for (var fj = 0; fj < 8; fj++) {
      if (!isFunc[8][size - 1 - fj]) setFunc(8, size - 1 - fj, false);
      if (!isFunc[size - 1 - fj][8]) setFunc(size - 1 - fj, 8, false);
    }

    // 填充数据比特（掩码 0: (r + c) % 2 === 0）
    var codewords = buildCodewords(bytes, version);
    var bitIdx = 0;
    var totalBits = codewords.length * 8;
    var upward = true;

    for (var col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--;
      for (var step = 0; step < size; step++) {
        var row = upward ? size - 1 - step : step;
        for (var dx = 0; dx < 2; dx++) {
          var cc2 = col - dx;
          if (isFunc[row][cc2]) continue;
          var bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          if ((row + cc2) % 2 === 0) bit ^= 1; // Mask pattern 0
          modules[row][cc2] = bit;
        }
      }
      upward = !upward;
    }

    // 写入格式信息：ECC-L (01) + Mask 0 (000) -> 5-bit data = 01000 -> BCH+XOR 0x5412 = 0x77C4 (111011111000100)
    var formatBits = 0x77c4;
    for (var k = 0; k < 15; k++) {
      var darkBit = ((formatBits >> k) & 1) === 1;
      // 垂直方向
      if (k < 6) modules[k][8] = darkBit ? 1 : 0;
      else if (k < 8) modules[k + 1][8] = darkBit ? 1 : 0;
      else modules[size - 15 + k][8] = darkBit ? 1 : 0;

      // 水平方向
      if (k < 8) modules[8][size - 1 - k] = darkBit ? 1 : 0;
      else if (k < 9) modules[8][15 - k] = darkBit ? 1 : 0;
      else modules[8][14 - k] = darkBit ? 1 : 0;
    }

    return { size: size, version: version, modules: modules };
  }

  function renderQrSvg(text, pixelSize) {
    var qr = createQrMatrix(text);
    var quiet = 4;
    var total = qr.size + quiet * 2;
    var dim = pixelSize || 180;
    var paths = [];
    for (var r = 0; r < qr.size; r++) {
      for (var c = 0; c < qr.size; c++) {
        if (qr.modules[r][c]) {
          paths.push('M' + (c + quiet) + ',' + (r + quiet) + 'h1v1h-1z');
        }
      }
    }
    return (
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + total + ' ' + total + '" width="' + dim + '" height="' + dim + '" shape-rendering="crispEdges">' +
      '<rect width="100%" height="100%" fill="#ffffff"/>' +
      '<path d="' + paths.join('') + '" fill="#18181b"/>' +
      '</svg>'
    );
  }

  var api = { createQrMatrix: createQrMatrix, renderQrSvg: renderQrSvg };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MiniDeckQR = api;
})(typeof window !== 'undefined' ? window : globalThis);
