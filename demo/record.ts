// Records the panel as an animated WebP. It drives a Chrome without a window through its
// debugging protocol, keeps a picture every time the page changes, and gives them to
// img2webp (from libwebp). The service must be running with ALLOW_INSECURE_ENDPOINTS=1,
// because the receivers are local, and so must demo/receiver.ts, after demo/seed.ts.
//
//   API_KEY=… bun demo/record.ts               writes demo/panel.webp
//   API_KEY=… THEME=dark bun demo/record.ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const service = Bun.env.SERVICE ?? "http://localhost:3000";
const chrome =
  Bun.env.CHROME ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const out = Bun.env.OUT ?? `${import.meta.dir}/panel.webp`;
const theme = Bun.env.THEME ?? "light";
const key = Bun.env.API_KEY; // the one the service was started with
if (!key) throw new Error("API_KEY is not set");
const [WIDTH, HEIGHT, SCALE, PORT] = [1280, 720, 1.5, 9333];
const LONGEST = 3500; // milliseconds a still picture stays: waiting is cut short

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await fetch(`${service}/api${path}`, {
    method,
    headers: { authorization: `Bearer ${key}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status}`);
  return response.json() as Promise<T>;
}

// The recording starts from a quiet service: nothing pending
const [application] = await call<{ id: string }[]>("GET", "/applications");
if (!application) throw new Error("no application: run seed.ts first");
for (;;) {
  const { pending } = await call<{ pending: number }>("GET", "/stats");
  if (pending === 0) break;
  console.log(`waiting for ${pending} pending deliveries`);
  await Bun.sleep(5000);
}

const work = mkdtempSync(join(tmpdir(), "panel-recording-"));
const browser = Bun.spawn(
  [
    chrome,
    "--headless=new",
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${work}/chrome`, // its own profile, so an open Chrome is left alone
    "--hide-scrollbars",
    "--lang=en-US",
    `--force-device-scale-factor=${SCALE}`,
    `--window-size=${WIDTH},${HEIGHT}`,
    "about:blank",
  ],
  { stdio: ["ignore", "ignore", "ignore"] },
);

try {
  let target: { webSocketDebuggerUrl: string } | undefined;
  for (let tries = 0; !target; tries++) {
    if (tries > 50) throw new Error("Chrome did not open its debugging port");
    await Bun.sleep(200);
    const list = await fetch(`http://127.0.0.1:${PORT}/json/list`).then(
      (response) =>
        response.json() as Promise<
          { type: string; webSocketDebuggerUrl: string }[]
        >,
      () => [],
    );
    target = list.find((entry) => entry.type === "page");
  }

  const socket = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(new Error("no connection to Chrome"));
  });
  let last = 0;
  const waiting = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(String(data));
    const asked = waiting.get(message.id);
    if (!asked) return;
    waiting.delete(message.id);
    if (message.error) asked.reject(new Error(message.error.message));
    else asked.resolve(message.result);
  };
  const cdp = <T = any>(method: string, params: object = {}) =>
    new Promise<T>((resolve, reject) => {
      waiting.set(++last, { resolve, reject });
      socket.send(JSON.stringify({ id: last, method, params }));
    });

  async function evaluate<T>(expression: string): Promise<T> {
    const { result, exceptionDetails } = await cdp("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (exceptionDetails)
      throw new Error(`${exceptionDetails.text} in ${expression}`);
    return result.value;
  }
  async function until(what: string, expression: string, ms = 20_000) {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100))
      if (await evaluate<boolean>(`Boolean(${expression})`)) return;
    const text = await evaluate<string>(
      `location.href + " pointer:" + typeof pointTo + " key:" + (sessionStorage.getItem("signed-and-delivered:key") !== null) + "\\n" + document.body.innerText.slice(0, 600)`,
    );
    throw new Error(`timed out waiting for ${what}. The page showed:\n${text}`);
  }

  await cdp("Page.enable");
  await cdp("Emulation.setDeviceMetricsOverride", {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 0, // the one Chrome was started with
    mobile: false,
  });
  await cdp("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-color-scheme", value: theme }],
  });
  // The key of this tab, and a pointer to see: a Chrome without a window draws none
  await cdp("Page.addScriptToEvaluateOnNewDocument", {
    source: `
      if (location.protocol !== "about:") sessionStorage.setItem("signed-and-delivered:key", ${JSON.stringify(key)});
      addEventListener("DOMContentLoaded", () => {
        document.head.insertAdjacentHTML("beforeend", \`<style>
          #pointer { position: fixed; left: -4px; top: -2px; z-index: 2147483647; pointer-events: none;
            transform: translate(${WIDTH * 0.62}px, ${HEIGHT * 0.55}px); transition: transform 600ms cubic-bezier(.3, 0, .2, 1); }
          #ring { position: fixed; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%;
            border: 2px solid rgb(40 120 255 / .9); background: rgb(40 120 255 / .2); z-index: 2147483646; pointer-events: none; opacity: 0; }
          #ring.go { animation: ring 450ms ease-out; }
          @keyframes ring { from { opacity: 1; transform: scale(.3); } to { opacity: 0; transform: scale(1); } }
        </style>\`);
        document.body.insertAdjacentHTML("beforeend", \`<div id="ring"></div>
          <svg id="pointer" width="24" height="24" viewBox="0 0 24 24"><path
            d="M4 2v18l5-4.5 3.2 6.5 2.6-1.2-3.1-6.3H18z" fill="#111" stroke="#fff"
            stroke-width="1.3" stroke-linejoin="round"/></svg>\`);
      });
      window.pointTo = (x, y) => { document.getElementById("pointer").style.transform = \`translate(\${x}px, \${y}px)\`; };
      window.ringAt = (x, y) => {
        const ring = document.getElementById("ring");
        ring.style.left = x + "px"; ring.style.top = y + "px";
        ring.classList.remove("go"); void ring.offsetWidth; ring.classList.add("go");
      };`,
  });

  // A picture every time the page is not what it was
  const frames: { file: string; at: number }[] = [];
  let recording = false;
  let previous = "";
  const pictures = (async () => {
    for (; !recording; await Bun.sleep(20));
    while (recording) {
      const at = performance.now();
      const { data } = await cdp<{ data: string }>("Page.captureScreenshot", {
        format: "png",
        optimizeForSpeed: true,
      });
      if (data === previous) continue;
      previous = data;
      const file = `${work}/${String(frames.length).padStart(4, "0")}.png`;
      await Bun.write(file, Buffer.from(data, "base64"));
      frames.push({ file, at });
    }
  })();

  const mouse = (type: string, x: number, y: number, button = "left") =>
    cdp("Input.dispatchMouseEvent", { type, x, y, button, clickCount: 1 });
  /** Moves the pointer to an element, shows the click and makes it. */
  async function click(element: string) {
    const { x, y, clear } = await evaluate<{
      x: number;
      y: number;
      clear: boolean;
    }>(`(() => {
      const box = (${element}).getBoundingClientRect();
      const at = { x: Math.round(box.x + Math.min(box.width / 2, 60)), y: Math.round(box.y + box.height / 2) };
      pointTo(at.x, at.y);
      return { ...at, clear: (${element}).contains(document.elementFromPoint(at.x, at.y)) };
    })()`);
    if (!clear) throw new Error(`something covers ${element}`);
    await Bun.sleep(700);
    await mouse("mouseMoved", x, y, "none");
    await Bun.sleep(250);
    await evaluate(`ringAt(${x}, ${y})`);
    await Bun.sleep(220);
    await mouse("mousePressed", x, y);
    await mouse("mouseReleased", x, y);
  }
  const section = `[...document.querySelectorAll("section")].find((one) => one.querySelector("h2").textContent.endsWith("/fails-twice"))`;

  // 1. The overview
  await cdp("Page.navigate", { url: `${service}/` });
  await until(
    "the overview",
    `document.querySelector("tbody a") && !document.querySelector(".tiles").textContent.includes("…")`,
  );
  recording = true;
  await Bun.sleep(2200);

  // 2. The application, down to its messages
  await click(`document.querySelector("tbody a")`);
  await until(
    "the application",
    `document.querySelectorAll("table")[1]?.querySelectorAll("tbody tr").length > 0`,
  );
  await Bun.sleep(1800);
  await evaluate(
    `[...document.querySelectorAll("h2")].find((one) => one.textContent === "Messages").scrollIntoView({ behavior: "smooth" })`,
  );
  await Bun.sleep(1500);

  // 3. Something happens in the store, and its message shows up
  const { id } = await call<{ id: string }>(
    "POST",
    `/applications/${application.id}/messages`,
    {
      type: "order.paid",
      data: { orderId: 8841, total: "129.00" },
    },
  );
  const link = `document.querySelector('a[href="#/messages/${id}"]')`;
  await until("the new message", link);
  await Bun.sleep(1600);
  await click(link);

  // 4. One endpoint took it, the other failed and is asked again five seconds later
  await until(
    "the second attempt",
    `(${section})?.querySelectorAll("tbody tr").length >= 2`,
  );
  await evaluate(
    `(${section}).scrollIntoView({ behavior: "smooth", block: "nearest" })`,
  );
  await Bun.sleep(2600);

  // 5. The third attempt is five minutes away. Resend makes it now
  await click(`(${section}).querySelector("button")`);
  await until(
    "the delivery",
    `(${section}).querySelector(".state").textContent === "delivered"`,
  );
  await evaluate(
    `scrollTo({ top: document.body.scrollHeight, behavior: "smooth" })`,
  );
  await Bun.sleep(3200);

  recording = false;
  await pictures;
  socket.close();

  const options = ["-loop", "0", "-min_size"];
  const list = frames.flatMap(({ file, at }, index) => {
    const next = frames[index + 1]?.at ?? at + 3000;
    return [
      "-lossless",
      "-d",
      String(Math.round(Math.min(next - at, LONGEST))),
      file,
    ];
  });
  await Bun.write(
    `${work}/frames.txt`,
    [...options, ...list, "-o", out].join("\n"),
  );
  const { exitCode } = Bun.spawnSync(["img2webp", `${work}/frames.txt`], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  if (exitCode !== 0) throw new Error("img2webp failed");
  const seconds = (frames.at(-1)!.at - frames[0]!.at) / 1000;
  console.log(
    `${out}: ${frames.length} pictures over ${seconds.toFixed(1)} s, ${(Bun.file(out).size / 1024).toFixed(0)} KiB, kept in ${work}`,
  );
} finally {
  browser.kill();
}
