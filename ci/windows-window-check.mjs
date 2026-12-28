// Starts a built Gateway Soft on Windows, presses its window buttons and checks that it still answers.
// Usage: node windows-window-check.mjs <path to gateway-soft-rs.exe>
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const PORT = 9333;
const STEP_MS = 20_000;
// The app passes its own browser arguments, so the environment variable does not count; the policy does.
execFileSync("reg", [
  "add", "HKLM\\Software\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments",
  "/v", "gateway-soft-rs.exe", "/t", "REG_SZ", "/d", `--remote-debugging-port=${PORT} --remote-allow-origins=*`, "/f",
]);
const app = spawn(process.argv[2], [], {
  env: {
    ...process.env,
    GS_DATA_DIR: mkdtempSync(join(tmpdir(), "gs-window-")),
  },
  stdio: "inherit",
});
app.on("exit", (code) => console.log(`app exited with ${code}`));

const limit = (promise, what) =>
  Promise.race([
    promise,
    delay(STEP_MS).then(() => {
      throw new Error(`no answer in ${STEP_MS / 1000} s: ${what}`);
    }),
  ]);

async function connect(target) {
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = fail)));
  let id = 0;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    waiting.get(message.id)?.(message);
    waiting.delete(message.id);
  };
  const send = (method, params) =>
    new Promise((ok) => (waiting.set(++id, ok), ws.send(JSON.stringify({ id, method, params }))));
  const evaluate = async (expression) => {
    const { result } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(JSON.stringify(result.exceptionDetails));
    return result.result.value;
  };
  return { ws, send, evaluate };
}

/** The page of the main window (the splash screen is another one). */
async function mainPage() {
  let seen = "nothing";
  for (let i = 0; i < 40; i++) {
    const targets = await fetch(`http://127.0.0.1:${PORT}/json`).then(
      (r) => r.json(),
      (e) => ((seen = `${e.message} ${e.cause?.code}`), []),
    );
    for (const target of targets.filter((t) => t.type === "page")) {
      const page = await connect(target);
      const label = await page.evaluate("window.__TAURI_INTERNALS__?.metadata?.currentWebview?.label");
      seen = `${target.url} label=${label}`;
      if (label === "main") return page;
      page.ws.close();
    }
    await delay(1000);
  }
  throw new Error(`the main window did not come up, last seen: ${seen}`);
}

/** Windows' own view: does the window answer messages (what "not responding" is based on), and its size. */
function windowState() {
  const script = `
Add-Type 'using System; using System.Runtime.InteropServices; public class W {
  public struct R { public int L, T, Rt, B; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out R r);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); }'
$p = Get-Process -Id ${app.pid}; $r = New-Object W+R; [void][W]::GetWindowRect($p.MainWindowHandle, [ref]$r)
"$($p.Responding) visible=$([W]::IsWindowVisible($p.MainWindowHandle)) $($r.Rt - $r.L)x$($r.B - $r.T)"`;
  return execFileSync("pwsh", ["-NoProfile", "-Command", script], { encoding: "utf8" }).trim();
}

const invoke = (page, command) => page.evaluate(`window.__TAURI_INTERNALS__.invoke("plugin:gateway|${command}")`);

async function clickFullscreen(page) {
  const spot = await page.evaluate(`(() => {
    const icon = document.querySelector('[class*="i-mdi-fullscreen"]');
    const r = (icon?.closest("button") ?? icon)?.getBoundingClientRect();
    return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`);
  if (!spot) {
    console.log("  no button on this page: the command is called directly");
    return invoke(page, "shell_fullscreen");
  }
  for (const type of ["mousePressed", "mouseReleased"])
    await page.send("Input.dispatchMouseEvent", { type, ...spot, button: "left", clickCount: 1 });
}

let failed = false;
try {
  const page = await mainPage().catch((error) => {
    const ps = `Get-CimInstance Win32_Process -Filter "name='msedgewebview2.exe'" | Select -First 3 -Expand CommandLine`;
    console.log(execFileSync("pwsh", ["-NoProfile", "-Command", ps], { encoding: "utf8" }));
    throw error;
  });
  await delay(8000);
  console.log(`start: responding=${windowState()}`);
  const steps = [
    ["fullscreen on", () => clickFullscreen(page)],
    ["fullscreen off", () => clickFullscreen(page)],
    ["maximize", () => invoke(page, "shell_maximize")],
    ["unmaximize", () => invoke(page, "shell_maximize")],
    ["minimize", () => invoke(page, "shell_minimize")],
  ];
  for (const [name, act] of steps) {
    await limit(act(), name);
    await delay(2000);
    const state = windowState();
    console.log(`${name}: responding=${state}`);
    if (!state.startsWith("True")) throw new Error(`the window does not answer after: ${name}`);
    await limit(page.evaluate(`window.__TAURI_INTERNALS__.invoke("plugin:gateway|phone_is_valid", { number: "+79001234567", input: "+79001234567", phone: "+79001234567" }).then(() => 1, () => 1)`), `a command after: ${name}`);
  }
  console.log("OK: the app answers after every button");
} catch (error) {
  failed = true;
  console.log(`FAILED: ${error.message}`);
  try {
    console.log(`end: responding=${windowState()}`);
  } catch {}
}
app.kill();
process.exit(failed ? 1 : 0);
