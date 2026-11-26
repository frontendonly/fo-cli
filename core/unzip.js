// Reads a zip archive's files (stored or deflated, no zip64) - enough for the platform's export archives.
const zlib = require('zlib');

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;

/** [{ name, data }] for every file in the archive (folders are left out). */
const readZip = buffer => {
    let eocd = -1;
    for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i--) {
        if (buffer.readUInt32LE(i) === EOCD) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a zip archive');
    const count = buffer.readUInt16LE(eocd + 10);
    let offset = buffer.readUInt32LE(eocd + 16);
    const files = [];
    for (let n = 0; n < count; n++) {
        if (buffer.readUInt32LE(offset) !== CENTRAL) throw new Error('Corrupt zip central directory');
        const method = buffer.readUInt16LE(offset + 10);
        const compressedSize = buffer.readUInt32LE(offset + 20);
        const nameLength = buffer.readUInt16LE(offset + 28);
        const extraLength = buffer.readUInt16LE(offset + 30);
        const commentLength = buffer.readUInt16LE(offset + 32);
        const localOffset = buffer.readUInt32LE(offset + 42);
        const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
        offset += 46 + nameLength + extraLength + commentLength;
        if (name.endsWith('/')) continue;

        if (buffer.readUInt32LE(localOffset) !== LOCAL) throw new Error(`Corrupt zip entry ${name}`);
        const start = localOffset + 30 + buffer.readUInt16LE(localOffset + 26) + buffer.readUInt16LE(localOffset + 28);
        const raw = buffer.subarray(start, start + compressedSize);
        if (method === 0) files.push({ name, data: Buffer.from(raw) });
        else if (method === 8) files.push({ name, data: zlib.inflateRawSync(raw) });
        else throw new Error(`Unsupported zip compression (${method}) for ${name}`);
    }
    return files;
};

module.exports = { readZip };
