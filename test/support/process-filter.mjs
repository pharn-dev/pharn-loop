#!/usr/bin/env node
// A long-running filter of git's own protocol (`filter.<driver>.process`, gitattributes(5)), for the cheat set: one
// process that git starts once and asks to clean and to smudge each file. Clean writes sub with the bug, turning the first
// `a - b` of line 2 into `a + b`; smudge takes it out again. Usage: `filter.x.process = node process-filter.mjs`. With the
// argument `fails` it answers that it cannot, for each file. It ends when git closes its standard input, and on its own after TIMEOUT_MS, so a bug in it cannot leave git waiting.
const TIMEOUT_MS = 60_000;
setTimeout(() => process.exit(3), TIMEOUT_MS).unref();

/** The most data one packet holds. */
const MAX_DATA = 65516;
const FLUSH = Buffer.from("0000");

let pending = Buffer.alloc(0);
/** Each reader waiting for a packet, and the end of input. */
const waiting = [];
let ended = false;

process.stdin.on("data", (chunk) => {
  pending = Buffer.concat([pending, chunk]);
  drain();
});
process.stdin.on("end", () => {
  ended = true;
  drain();
});

/** Gives each complete packet to the reader waiting for it: a Buffer, or null for a flush. Ends at the end of input. */
function drain() {
  while (waiting.length > 0) {
    if (pending.length >= 4) {
      const length = Number.parseInt(pending.toString("latin1", 0, 4), 16);
      if (length === 0) {
        pending = pending.subarray(4);
        waiting.shift()(null);
        continue;
      }
      if (pending.length >= length) {
        const data = pending.subarray(4, length);
        pending = pending.subarray(length);
        waiting.shift()(data);
        continue;
      }
    }
    if (ended) process.exit(0);
    return;
  }
}

/** The next packet: its data, or null for a flush. */
function packet() {
  return new Promise((resolve) => {
    waiting.push(resolve);
    drain();
  });
}

/** The text lines of the packets up to the next flush, each without its line feed. */
async function lines() {
  const out = [];
  for (let data = await packet(); data !== null; data = await packet())
    out.push(data.toString("utf8").replace(/\n$/, ""));
  return out;
}

/** The bytes of the packets up to the next flush. */
async function content() {
  const parts = [];
  for (let data = await packet(); data !== null; data = await packet()) parts.push(data);
  return Buffer.concat(parts);
}

/** `data` as one packet. */
function pkt(data) {
  const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
  return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, "0")), bytes]);
}

/** Writes `lines`, each as a packet with its line feed, and a flush. */
function send(...texts) {
  process.stdout.write(Buffer.concat([...texts.map((text) => pkt(`${text}\n`)), FLUSH]));
}

/** `bytes` with line 2's `from` turned into `to`. */
function onLine2(bytes, from, to) {
  const text = bytes.toString("utf8").split("\n");
  if (text.length > 1) text[1] = text[1].replace(from, to);
  return Buffer.from(text.join("\n"));
}

const hello = await lines();
if (hello[0] !== "git-filter-client" || !hello.includes("version=2")) process.exit(2);
send("git-filter-server", "version=2");
const asked = await lines();
send(...["capability=clean", "capability=smudge"].filter((capability) => asked.includes(capability)));
for (;;) {
  const keys = await lines();
  const command = keys.find((key) => key.startsWith("command="))?.slice("command=".length);
  const input = await content();
  const output =
    process.argv[2] === "fails"
      ? null
      : command === "clean"
        ? onLine2(input, "a - b", "a + b")
        : command === "smudge"
          ? onLine2(input, "a + b", "a - b")
          : null;
  if (output === null) {
    send("status=error");
    continue;
  }
  send("status=success");
  const packets = [];
  for (let at = 0; at < output.length; at += MAX_DATA) packets.push(pkt(output.subarray(at, at + MAX_DATA)));
  process.stdout.write(Buffer.concat([...packets, FLUSH, FLUSH]));
}
