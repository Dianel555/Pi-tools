import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

function python(script: string) {
  const result = spawnSync(process.env.PYTHON || "python", ["-c", `
import os, sys, tempfile, json, builtins
sys.path.insert(0, ${JSON.stringify(resolve("packages/pi-hud"))})
import data
with tempfile.TemporaryDirectory() as root:
    path = os.path.join(root, "session.jsonl")
${script.split("\n").map(line => "    " + line).join("\n")}
`], { encoding: "utf8", timeout: 15_000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr || result.stdout);
}

test("session accounting reads only appended bytes and keeps reconciliation semantics", () => python(String.raw`
entry = json.dumps({"type":"message", "message":{"role":"assistant", "usage":{"cost":1}}}) + "\n"
with open(path, "w") as f:
    f.write(entry * 20000)
reader = data._SessionReader()
initial, _ = reader.read(path)
assert initial[0] == 20000, initial
real_open = builtins.open
read_bytes = [0]
class Count:
    def __init__(self, handle): self.handle = handle
    def __getattr__(self, name): return getattr(self.handle, name)
    def read(self, *args):
        chunk = self.handle.read(*args); read_bytes[0] += len(chunk); return chunk
    def readline(self, *args):
        chunk = self.handle.readline(*args); read_bytes[0] += len(chunk); return chunk
    def __enter__(self): return self
    def __exit__(self, *args): self.handle.close()
def counting_open(*args, **kwargs): return Count(real_open(*args, **kwargs))
with open(path, "a") as f: f.write(entry)
builtins.open = counting_open
try:
    updated, _ = reader.read(path)
finally:
    builtins.open = real_open
assert updated[0] == 20001, updated
assert read_bytes[0] < 10000, read_bytes
assert len(reader.events) == 0
assert len(reader.tail) == 2000
`));

test("session accounting handles partial records, truncation, replacement and switching", () => python(String.raw`
def event(cost): return json.dumps({"type":"usage", "usage":{"cost":cost}})
reader = data._SessionReader()
with open(path, "w") as f: f.write(event(2))
assert reader.read(path)[0][0] == 2
with open(path, "a") as f: f.write("\n" + event(3)[:10])
assert reader.read(path)[0][0] == 2
with open(path, "a") as f: f.write(event(3)[10:] + "\n")
assert reader.read(path)[0][0] == 5
with open(path, "w") as f: f.write(event(1) + "\n")
assert reader.read(path)[0][0] == 1
replacement = path + ".new"
with open(replacement, "w") as f: f.write(event(7) + "\n")
os.replace(replacement, path)
assert reader.read(path)[0][0] == 7
other = path + ".other"
with open(other, "w") as f: f.write(event(9) + "\n")
assert reader.read(other)[0][0] == 9
assert reader.read(path)[0][0] == 7
`));

test("session reader bounds huge records and per-poll work with explicit incomplete status", () => python(String.raw`
reader = data._SessionReader()
reader.MAX_RECORD_BYTES = 100
reader.MAX_REFRESH_BYTES = 200
with open(path, "w") as f:
    f.write("x" * 500 + "\n")
    f.write((json.dumps({"type":"usage", "usage":{"cost":1}}) + "\n") * 20)
first, _ = reader.read(path)
assert reader.warning and reader.pending, (reader.warning, reader.pending)
for _ in range(20):
    values, _ = reader.read(path)
    if not reader.pending: break
assert not reader.pending
assert values[0] == 20, values
assert "incomplete" in reader.warning
`));

test("bounded reverse tail preserves UTF-8, CRLF and final unterminated records", () => python(`
from collections import deque
for block in (1, 3, 8, 65536):
    data.TAIL_BLOCK_SIZE = block
    for text in ("", "a", "a\\n", "é中😀\\n" * 30, "a\\r\\nb\\r\\n", "a\\rb\\r", "x" * 80 + "\\ny"):
        with open(path, "w", encoding="utf-8", newline="") as f: f.write(text)
        for n in (0, 1, 2, 200):
            with open(path, encoding="utf-8") as f: expected = list(deque(f, maxlen=n))
            assert data.tail_jsonl(path, n) == expected, (text, n, block)
data.MAX_TAIL_BYTES = 128
with open(path, "w") as f: f.write("x" * 1000)
assert data.tail_jsonl(path) == []
`));
