// A stand-in for minidump-stackwalk in tests: same arguments, same --json
// output shape (rust-minidump's), without needing the real tool installed.
import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
if (!args.includes("--json")) {
  console.error("expected --json");
  process.exit(2);
}
// Hang, to test the CLI's timeout.
if (process.env.FAKE_STACKWALK_SLEEP_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.FAKE_STACKWALK_SLEEP_MS));
const file = args[args.length - 1];
const bytes = readFileSync(file);
if (bytes.subarray(0, 4).toString("latin1") !== "MDMP") {
  console.error("Error: HeaderMismatch: the file isn't a minidump");
  process.exit(1);
}
const symbols = args.includes("--symbols-path");
console.log(
  JSON.stringify({
    status: "OK",
    system_info: { os: "Windows NT", os_ver: "10.0.26200", cpu_arch: "amd64" },
    crash_info: { type: "EXCEPTION_ACCESS_VIOLATION_WRITE", address: "0x0000000000000000", crashing_thread: 0 },
    crashing_thread: {
      thread_id: 1,
      frames: [
        { frame: 0, module: "my_addon.node", function: symbols ? "Renderer::draw" : null, module_offset: "0x1a2b", offset: "0x7ff600001a2b", trust: "context" },
        { frame: 1, module: "electron.exe", function: null, module_offset: "0x55aa", offset: "0x7ff6000055aa", trust: "cfi" },
      ],
    },
    threads: [],
    modules: [
      { filename: "my_addon.node", code_id: "ABCD1234", debug_id: "1111AAAA", version: "1.0.0", missing_symbols: !symbols },
      { filename: "electron.exe", code_id: "EEEE", debug_id: "2222BBBB", version: "39.2.0", missing_symbols: true },
    ],
  }),
);
