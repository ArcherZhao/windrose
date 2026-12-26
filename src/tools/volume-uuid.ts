// Darwin sys/attr.h. Query the volume of the directory itself, including
// paths reached through macOS Data volume firmlinks.
let library: ReturnType<typeof import("node:ffi").dlopen> | undefined;

export function directoryVolumeUuid(cwd: string) {
  if (process.platform !== "darwin") return;
  try {
    library ??= process.getBuiltinModule("node:ffi")!.dlopen("/usr/lib/libSystem.B.dylib", {
      getattrlist: { arguments: ["string", "buffer", "buffer", "u64", "u64"], return: "i32" },
    });
    const attributes = Buffer.alloc(24);
    attributes.writeUInt16LE(5); // ATTR_BIT_MAP_COUNT
    attributes.writeUInt32LE(0x80040000, 8); // ATTR_VOL_INFO | ATTR_VOL_UUID
    const result = Buffer.alloc(20); // uint32 length followed by uuid_t
    if (library.functions.getattrlist(cwd, attributes, result, 20n, 0n) !== 0 ||
        result.readUInt32LE() !== result.length) return;
    const uuid = result.subarray(4).toString("hex");
    if (uuid !== "0".repeat(32)) return uuid;
  } catch {
    // Unsupported filesystems or unavailable FFI leave confirmation manual.
    return;
  }
}
