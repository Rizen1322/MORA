// OPFS can stop part-way through copying an exported sql.js image.
// Check the SQLite header and page count before treating it as a library.
export function completeSqliteImage(header: Uint8Array, size = header.byteLength): boolean {
  if (header.length < 100 || String.fromCharCode(...header.subarray(0, 16)) !== 'SQLite format 3\0') return false;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const encoded = view.getUint16(16);
  const pageSize = encoded === 1 ? 65536 : encoded;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0 || size % pageSize !== 0) return false;
  // The stored count is authoritative only when the change counters match.
  const pages = view.getUint32(28);
  return !pages || view.getUint32(24) !== view.getUint32(92) || pages * pageSize === size;
}
