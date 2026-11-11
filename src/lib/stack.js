// Parsing stack traces sent as text (the simple JSON format): V8/JavaScript,
// Rust panic backtraces, .NET/Unity and Godot script backtraces.
// Frames come back crashing frame first: { function, module, filename, lineno, colno }.

const num = (s) => (s === undefined || s === "" ? undefined : Number(s));

function v8(lines) {
  const frames = [];
  for (const l of lines) {
    let m = /^\s*at (?:async )?(.+?) \((.+?)(?::(\d+))?(?::(\d+))?\)\s*$/.exec(l);
    if (m) {
      frames.push({ function: m[1], filename: m[2], lineno: num(m[3]), colno: num(m[4]) });
      continue;
    }
    m = /^\s*at (?:async )?(.+?)(?::(\d+))?(?::(\d+))?\s*$/.exec(l);
    if (m && /[/\\:]/.test(m[1])) frames.push({ function: "<anonymous>", filename: m[1], lineno: num(m[2]), colno: num(m[3]) });
  }
  return frames;
}

function rust(lines) {
  const frames = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\d+:\s+(?:0x[0-9a-f]+ - )?(.+?)\s*$/i.exec(lines[i]);
    if (!m) continue;
    const sym = m[1].replace(/::h[0-9a-f]{16}$/, "");
    const at = /^\s+at (.+?)(?::(\d+))?(?::(\d+))?\s*$/.exec(lines[i + 1] ?? "");
    const cut = sym.lastIndexOf("::");
    frames.push({
      function: cut >= 0 ? sym.slice(cut + 2) : sym,
      module: cut >= 0 ? sym.slice(0, cut) : undefined,
      filename: at?.[1],
      lineno: num(at?.[2]),
      colno: num(at?.[3]),
    });
    if (at) i++;
  }
  return frames;
}

function dotnet(lines) {
  const frames = [];
  for (const l of lines) {
    // .NET:  at Namespace.Class.Method (args) [0x00000] in /path/File.cs:12
    let m = /^\s*at ([\w.`<>+$\[\],]+)\.([\w`<>$]+)\s*\(([^)]*)\)(?:\s*\[0x[0-9a-f]+\])?(?:\s+in\s+(.+?)(?::(?:line )?(\d+))?)?\s*$/i.exec(l);
    if (m) {
      frames.push({ module: m[1], function: m[2], filename: m[4] && m[4] !== "<filename unknown>" ? m[4] : undefined, lineno: num(m[5]) || undefined });
      continue;
    }
    // Unity:  MyScript.Update () (at Assets/MyScript.cs:10)   or   UnityEngine.Debug:Log (object)
    m = /^\s*([\w.`<>+$]+)[:.]([\w`<>$]+)\s*\(([^)]*)\)(?:\s*\(at (.+?):(\d+)\))?\s*$/.exec(l);
    if (m) frames.push({ module: m[1], function: m[2], filename: m[4], lineno: num(m[5]) });
  }
  return frames;
}

function godot(lines) {
  const frames = [];
  for (const l of lines) {
    // Frame 0 - res://main.gd:5 in function '_ready'
    let m = /^\s*Frame \d+ - (res:\/\/[^:]+|[^:]+\.(?:gd|cs)):(\d+) in function '([^']+)'/.exec(l);
    if (m) {
      frames.push({ function: m[3], module: m[1], filename: m[1], lineno: num(m[2]) });
      continue;
    }
    // [0] _ready (res://main.gd:5)   or   at: _ready (res://main.gd:5)
    m = /^\s*(?:\[\d+\]|at:)\s*([\w<>.]+)\s*\((res:\/\/[^:)]+):(\d+)\)/.exec(l);
    if (m) frames.push({ function: m[1], module: m[2], filename: m[2], lineno: num(m[3]) });
  }
  return frames;
}

/**
 * @param {string} stack
 * @returns {{ format: "v8"|"rust"|"dotnet"|"godot"|null, frames: Array<object>, type?: string, message?: string }}
 */
export function parseStack(stack) {
  const lines = String(stack ?? "").split(/\r?\n/).slice(0, 500);
  const head = lines[0]?.trim() ?? "";
  const tries = [];
  // Rust backtraces also have "at file:line" lines, so they're tried first.
  if (lines.some((l) => /panicked at|^\s*\d+:\s+\S/.test(l))) tries.push(["rust", rust]);
  if (lines.some((l) => /^\s*at .+(:\d+|\))\s*$/.test(l) && !/\s+in\s+|\[0x/.test(l))) tries.push(["v8", v8]);
  if (lines.some((l) => /res:\/\//.test(l))) tries.push(["godot", godot]);
  tries.push(["dotnet", dotnet]);
  for (const [format, fn] of tries) {
    const frames = fn(lines);
    if (frames.length) {
      const out = { format, frames };
      if (format === "v8") {
        const m = /^([A-Za-z_$][\w$.]*(?:Error|Exception)?):\s*(.*)$/.exec(head);
        if (m && !head.startsWith("at ")) Object.assign(out, { type: m[1], message: m[2] });
      } else if (format === "rust") {
        const p = lines.findIndex((l) => /panicked at/.test(l));
        if (p >= 0) {
          // Rust 1.73+: "thread 'main' panicked at src/main.rs:4:5:\nmessage"
          // older:       "thread 'main' panicked at 'message', src/main.rs:4:5"
          const old = /panicked at '(.*)', /.exec(lines[p]);
          out.type = "panic";
          out.message = old ? old[1] : (lines[p + 1] ?? "").trim();
        }
      } else if (format === "dotnet") {
        const m = /^([\w.]+(?:Exception|Error)):\s*(.*)$/.exec(head);
        if (m) Object.assign(out, { type: m[1], message: m[2] });
      }
      return out;
    }
  }
  return { format: null, frames: [] };
}
