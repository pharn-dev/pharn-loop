// Renders demo.html, frame by frame, into the GIF the README shows.
//
//   node assets/demo/render.mjs assets/demo.gif
//
// It needs ffmpeg and Playwright with Chromium. Neither is a dependency of this repository: install them elsewhere and
// point NODE_PATH at that node_modules directory. demo.html holds the text, and says where each line comes from.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const { chromium } = createRequire(import.meta.url)("playwright");
const out = resolve(process.argv[2] ?? "demo.gif");
const page = fileURLToPath(new URL("./demo.html", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "demo-"));

const browser = await chromium.launch();
try {
  const tab = await browser.newPage({ viewport: { width: 960, height: 540 } });
  await tab.goto(pathToFileURL(page).href);
  const seconds = await tab.evaluate("demoFrames.map((frame) => frame.seconds)");
  const list = [];
  for (const [i, duration] of seconds.entries()) {
    await tab.evaluate(`show(${i})`);
    await tab.screenshot({ path: join(dir, `${i}.png`) });
    list.push(`file '${i}.png'`, `duration ${duration}`);
  }
  // ffmpeg's concat reader drops the last duration unless the last file is named once more.
  writeFileSync(join(dir, "frames.txt"), `${[...list, `file '${seconds.length - 1}.png'`].join("\n")}\n`);
  const filter =
    "fps=20,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
  execFileSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-f", "concat", "-i", "frames.txt", "-vf", filter, "-loop", "0", out],
    { cwd: dir, stdio: "inherit" },
  );
  console.log(`${out}: ${seconds.length} frames, ${seconds.reduce((sum, s) => sum + s, 0).toFixed(1)} s`);
} finally {
  await browser.close();
  rmSync(dir, { recursive: true });
}
