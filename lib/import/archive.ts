import { openPromise, type Entry, type ZipFile } from "yauzl";
import { ImportError } from "./errors.ts";

// Bounds the central directory scan; exports hold one entry per attachment plus two files.
const maxEntries = 100_010;

async function readEntry(zip: ZipFile, entry: Entry, expectedSize: number) {
  if (!entry.canDecodeFileData() || entry.uncompressedSize !== expectedSize) {
    throw new ImportError("INVALID_ARCHIVE");
  }
  // validateEntrySizes makes yauzl fail if the data does not match the declared size.
  const stream = await zip.openReadStreamPromise(entry);
  const bytes = Buffer.alloc(expectedSize);
  let offset = 0;
  for await (const chunk of stream) {
    if (!(chunk instanceof Buffer) || offset + chunk.length > expectedSize) {
      stream.destroy();
      throw new ImportError("INVALID_ARCHIVE");
    }
    chunk.copy(bytes, offset);
    offset += chunk.length;
  }
  if (offset !== expectedSize) {
    throw new ImportError("INVALID_ARCHIVE");
  }
  return bytes;
}

// Entries are read by exact name into bounded buffers; nothing is extracted to disk.
export async function openArchive(path: string) {
  let zip: ZipFile;
  try {
    zip = await openPromise(path, {
      autoClose: false,
      decodeStrings: true,
      strictFileNames: true,
      validateEntrySizes: true,
    });
  } catch {
    throw new ImportError("INVALID_ARCHIVE");
  }
  const entries = new Map<string, Entry>();
  try {
    for await (const entry of zip.eachEntry()) {
      if (entries.size >= maxEntries || entries.has(entry.fileName)) {
        throw new ImportError("INVALID_ARCHIVE");
      }
      if (!entry.fileName.endsWith("/")) {
        entries.set(entry.fileName, entry);
      }
    }
  } catch (error) {
    zip.close();
    throw error instanceof ImportError ? error : new ImportError("INVALID_ARCHIVE");
  }
  return {
    size(name: string) {
      return entries.get(name)?.uncompressedSize;
    },
    async read(name: string, expectedSize: number) {
      const entry = entries.get(name);
      if (!entry) {
        throw new ImportError("INVALID_ARCHIVE");
      }
      try {
        return await readEntry(zip, entry, expectedSize);
      } catch (error) {
        throw error instanceof ImportError ? error : new ImportError("INVALID_ARCHIVE");
      }
    },
    close() {
      zip.close();
    },
  };
}
