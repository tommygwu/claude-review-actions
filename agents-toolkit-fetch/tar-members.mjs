import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const blockSize = 512;
const endBlock = Buffer.alloc(blockSize);

function field(header, start, end) {
  return header.toString("utf8", start, end).split("\0", 1)[0];
}

function readAt(fd, buffer, position) {
  if (readSync(fd, buffer, 0, buffer.length, position) !== buffer.length) {
    throw new Error("the toolkit archive is truncated");
  }
  return buffer;
}

function validChecksum(header) {
  const expected = field(header, 148, 156).trim();
  let actual = 0;
  for (let index = 0; index < header.length; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  return /^[0-7]+$/u.test(expected) && Number.parseInt(expected, 8) === actual;
}

function paxFields(data) {
  const fields = new Map();
  for (let start = 0; start < data.length;) {
    const space = data.indexOf(0x20, start);
    const length = space < 0 ? "" : data.toString("ascii", start, space);
    const end = start + Number(length);
    const equals = data.indexOf(0x3d, space + 1);
    if (
      !/^[1-9][0-9]*$/u.test(length) ||
      end > data.length ||
      equals <= space + 1 ||
      equals >= end - 1 ||
      data[end - 1] !== 0x0a
    ) {
      throw new Error("the toolkit archive has an invalid PAX record");
    }
    fields.set(
      data.toString("ascii", space + 1, equals),
      data.toString("utf8", equals + 1, end - 1)
    );
    start = end;
  }
  return fields;
}

export function* archiveMembers(file) {
  const fd = openSync(file, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const header = Buffer.alloc(blockSize);
    let attributes = new Map();
    let position = 0;
    while (position + blockSize <= fileSize) {
      readAt(fd, header, position);
      position += blockSize;
      if (header.equals(endBlock) && !attributes.size) return;
      const format = header.toString("ascii", 257, 263);
      const type = field(header, 156, 157);
      const extended = type === "x" || type === "g";
      const octal = field(header, 124, 136).trim();
      const override = extended ? undefined : attributes.get("size");
      const size = override === undefined ? Number.parseInt(octal, 8) : Number(override);
      const next = position + Math.ceil(size / blockSize) * blockSize;
      if (
        !["ustar\0", "ustar "].includes(format) ||
        !validChecksum(header) ||
        !/^[0-7]+$/u.test(octal) ||
        (override !== undefined && !/^\d+$/u.test(override)) ||
        !Number.isSafeInteger(size) ||
        next > fileSize
      ) {
        throw new Error("the toolkit archive has an invalid member header");
      }
      if (extended) {
        const fields = paxFields(readAt(fd, Buffer.alloc(size), position));
        if (type === "x") attributes = fields;
        else if (fields.has("path") || fields.has("size"))
          throw new Error("the toolkit archive has global member overrides");
      } else {
        if (!["", "0", "2", "5"].includes(type))
          throw new Error("the toolkit archive has an unsupported member type");
        const prefix = format === "ustar\0" ? field(header, 345, 500) : "";
        const name =
          attributes.get("path") ?? [prefix, field(header, 0, 100)].filter(Boolean).join("/");
        if (!name || name.includes("\0"))
          throw new Error("the toolkit archive has an invalid member name");
        yield { name, directory: type === "5" };
        attributes = new Map();
      }
      position = next;
    }
    throw new Error("the toolkit archive is missing its end marker");
  } finally {
    closeSync(fd);
  }
}
