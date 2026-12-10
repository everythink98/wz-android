import { crc32, deflateSync } from 'node:zlib';

function words(...values: number[]) {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32BE(value, index * 4));
  return bytes;
}

function chunk(type: string, ...data: Buffer[]) {
  const payload = Buffer.concat([Buffer.from(type), ...data]);
  return Buffer.concat([words(payload.length - 4), payload, words(crc32(payload))]);
}

export function widePngWithMetadata(animated: boolean) {
  const width = 2048;
  const frame = (color: number) => deflateSync(Buffer.concat([Buffer.alloc(1), Buffer.alloc(width * 4, color)]));
  const control = (sequence: number) =>
    chunk('fcTL', words(sequence, width, 1, 0, 0), Buffer.from([0, 1, 0, 10, 0, 0]));
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', words(width, 1), Buffer.from([8, 6, 0, 0, 0])),
    chunk('tEXt', Buffer.from(animated ? 'Description\0' : 'Description\0acTL'), Buffer.alloc(550 * 1024, 65)),
    ...(animated ? [chunk('acTL', words(2, 0)), control(0)] : []),
    chunk('IDAT', frame(20)),
    ...(animated ? [control(1), chunk('fdAT', words(2), frame(220))] : []),
    chunk('IEND')
  ]);
}
