const { open } = require('node:fs/promises');
const { Inflate } = require('fflate');
const { eligible, redact } = require('./github-source');
const { ruleSelection, importDependencies } = require('./github-selection');
const invalid = message => Object.assign(new Error(message), { status: 422 });
const crcTable = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
function safePath(name) {
  return name && name.length <= 1024 && !name.startsWith('/') && !/[\\:\x00-\x1f]/.test(name) &&
    !name.replace(/\/$/, '').split('/').some(part => !part || part === '..' || part === '.');
}

async function inspectArchive(filename) {
  const handle = await open(filename);
  try {
    const { size } = await handle.stat();
    if (!size || size > 8 * 1024 * 1024) throw invalid('ZIP 파일 크기 제한을 초과했습니다.');
    const read = async (position, length) => {
      if (position < 0 || length < 0 || position + length > size) throw invalid('ZIP 파일 구조가 올바르지 않습니다.');
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const result = await handle.read(buffer, offset, length - offset, position + offset);
        if (!result.bytesRead) throw invalid('ZIP 파일이 잘렸습니다.');
        offset += result.bytesRead;
      }
      return buffer;
    };
    const tail = await read(Math.max(0, size - 65557), Math.min(size, 65557));
    let end = -1;
    for (let i = tail.length - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tail.length) { end = i; break; }
    if (end < 0) throw invalid('ZIP 중앙 디렉터리를 찾을 수 없습니다.');
    const count = tail.readUInt16LE(end + 10), cdSize = tail.readUInt32LE(end + 12), cdOffset = tail.readUInt32LE(end + 16);
    if (tail.readUInt16LE(end + 4) || tail.readUInt16LE(end + 6) || tail.readUInt16LE(end + 8) !== count ||
        count > 1000 || cdSize > 512 * 1024 || cdOffset + cdSize > size - tail.length + end) throw invalid('분할 ZIP·ZIP64 또는 ZIP 항목 제한을 초과한 자료는 지원하지 않습니다.');
    const central = await read(cdOffset, cdSize), entries = [], names = new Set();
    let offset = 0, total = 0;
    for (let i = 0; i < count; i++) {
      if (offset + 46 > central.length || central.readUInt32LE(offset) !== 0x02014b50) throw invalid('ZIP 디렉터리 형식이 올바르지 않습니다.');
      const flags = central.readUInt16LE(offset + 8), method = central.readUInt16LE(offset + 10);
      const compressed = central.readUInt32LE(offset + 20), bytes = central.readUInt32LE(offset + 24);
      const nameSize = central.readUInt16LE(offset + 28), extra = central.readUInt16LE(offset + 30), comment = central.readUInt16LE(offset + 32);
      if (offset + 46 + nameSize + extra + comment > central.length) throw invalid('ZIP 항목 길이가 올바르지 않습니다.');
      let name;
      try { name = new TextDecoder('utf-8', { fatal: true }).decode(central.subarray(offset + 46, offset + 46 + nameSize)); }
      catch { throw invalid('UTF-8 파일명이 아닌 ZIP은 지원하지 않습니다.'); }
      const mode = (central.readUInt32LE(offset + 38) >>> 16) & 0xf000;
      if (!safePath(name) || names.has(name.toLowerCase()) || mode === 0xa000 || flags & 0x2041 || central.readUInt16LE(offset + 34) || ![0,8].includes(method)) throw invalid('ZIP에 안전하지 않은 경로·중복 경로·심볼릭 링크·암호화 항목이 있습니다.');
      names.add(name.toLowerCase()); total += bytes;
      if (bytes > 8 * 1024 * 1024 || total > 32 * 1024 * 1024 || bytes > Math.max(compressed, 1) * 200) throw invalid('ZIP 압축 해제 크기 또는 압축률 제한을 초과했습니다.');
      entries.push({ path: name, size: bytes, compressed, method, flags, crc: central.readUInt32LE(offset + 16), offset: central.readUInt32LE(offset + 42) });
      offset += 46 + nameSize + extra + comment;
    }
    if (offset !== central.length) throw invalid('ZIP 디렉터리에 지원하지 않는 데이터가 있습니다.');
    async function readEntry(entry, { verifyOnly = false } = {}) {
      const maximum = verifyOnly ? 8 * 1024 * 1024 : 30000;
      if (entry.size > maximum || entry.compressed > (verifyOnly ? 8 * 1024 * 1024 : 60000)) throw invalid('개별 ZIP 입력 제한을 초과했습니다.');
      const header = await read(entry.offset, 30);
      if (header.readUInt32LE() !== 0x04034b50 || header.readUInt16LE(8) !== entry.method || header.readUInt16LE(6) & 1) throw invalid('ZIP 로컬 헤더가 올바르지 않습니다.');
      const nameSize = header.readUInt16LE(26), extraSize = header.readUInt16LE(28);
      const localName = (await read(entry.offset + 30, nameSize)).toString('utf8');
      const start = entry.offset + 30 + nameSize + extraSize;
      if (localName !== entry.path || start + entry.compressed > cdOffset) throw invalid('ZIP 로컬 경로 또는 파일 범위가 올바르지 않습니다.');
      const compressed = await read(start, entry.compressed);
      const chunks = []; let expanded = 0, crc = 0xffffffff;
      const consume = chunk => {
        expanded += chunk.length;
        if (expanded > entry.size || expanded > maximum) throw invalid('ZIP 항목의 실제 압축 해제 크기가 제한을 초과했습니다.');
        for (const byte of chunk) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
        if (!verifyOnly) chunks.push(Buffer.from(chunk));
      };
      if (entry.method === 0) consume(compressed);
      else {
        const inflater = new Inflate(consume);
        for (let i = 0; i < compressed.length; i += 1024) inflater.push(compressed.subarray(i, i + 1024), i + 1024 >= compressed.length);
        if (!compressed.length) inflater.push(new Uint8Array(), true);
      }
      if (expanded !== entry.size || ((crc ^ 0xffffffff) >>> 0) !== entry.crc) throw invalid('ZIP 파일 크기 또는 CRC 검증에 실패했습니다.');
      if (verifyOnly) return;
      const output = Buffer.concat(chunks);
      try { const text = new TextDecoder('utf-8', { fatal: true }).decode(output); if (text.includes('\0')) throw new Error(); return redact(text); }
      catch { throw invalid('ZIP 소스가 UTF-8 텍스트가 아닙니다.'); }
    }
    return { entries, readEntry, close: () => handle.close() };
  } catch (error) { await handle.close(); throw error.status ? error : invalid('ZIP을 안전하게 읽지 못했습니다.'); }
}

async function extractArchive(filename, { question = '', remainingChars = 60000 } = {}) {
  const archive = await inspectArchive(filename);
  try {
    const candidates = archive.entries.filter(entry => !entry.path.endsWith('/') && (eligible(entry.path) || /\.(?:csv|tsv|log)$/i.test(entry.path) && eligible(entry.path.replace(/\.(?:csv|tsv|log)$/i, '.txt'))) && entry.size <= 30000 && entry.compressed <= 60000 &&
      !/\.(?:exe|dll|so|dylib|bin|jar|class|pyc|bat|cmd|com|msi|scr|wasm|zip|sh|ps1)$/i.test(entry.path));
    const available = new Map(candidates.map(entry => [entry.path, entry]));
    const small = candidates.length <= 40 && candidates.reduce((sum, entry) => sum + entry.size, 0) <= remainingChars;
    const pending = small ? candidates.map(entry => entry.path) : ruleSelection(candidates, question).paths;
    const files = [], seen = new Set(); let chars = 0;
    while (pending.length && files.length < 40) {
      const file = pending.shift(), entry = available.get(file);
      if (!entry || seen.has(file)) continue;
      seen.add(file);
      if (entry.size > remainingChars - chars) continue;
      const content = await archive.readEntry(entry);
      if (content.length > remainingChars - chars) continue;
      chars += content.length; files.push({ path: file, content });
      if (!small) pending.push(...importDependencies(files, new Set(available.keys())).paths.filter(name => !seen.has(name)));
    }
    return { files, eligibleCount: candidates.length, excludedCount: archive.entries.filter(entry => !entry.path.endsWith('/')).length - files.length,
      truncated: files.length < candidates.length, chars };
  } finally { await archive.close(); }
}
module.exports = { inspectArchive, extractArchive };
