// The extension's background as a browser runs it, for upload.test.ts: the
// built `background.js` in a worker thread of its own, with a stand-in for
// the extension API. Its storage is a file, as the browser's survives the
// background being stopped; the test stops it with `worker.terminate()`.
import { readFileSync, writeFileSync } from "node:fs";
import { getHeapStatistics } from "node:v8";
import { parentPort, workerData } from "node:worker_threads";

const { bundle, storage } = workerData;
const read = () => JSON.parse(readFileSync(storage, "utf8"));
const write = (value) => writeFileSync(storage, JSON.stringify(value));
const event = () => {
  const listeners = [];
  return {
    listeners,
    addListener: (listener) => listeners.push(listener),
  };
};
const changed = event();
const notify = (before, after, keys) => {
  const changes = {};
  for (const key of keys)
    if (JSON.stringify(before[key]) !== JSON.stringify(after[key]))
      changes[key] = { oldValue: before[key], newValue: after[key] };
  if (Object.keys(changes).length)
    for (const listener of changed.listeners) listener(changes, "local");
};
globalThis.chrome = {
  storage: {
    local: {
      get: async (keys) => {
        const value = read();
        return Object.fromEntries(
          keys.filter((key) => key in value).map((key) => [key, value[key]]),
        );
      },
      set: async (items) => {
        const before = read(),
          after = { ...before, ...items };
        write(after);
        notify(before, after, Object.keys(items));
      },
      remove: async (keys) => {
        const before = read(),
          after = { ...before };
        for (const key of keys) delete after[key];
        write(after);
        notify(before, after, keys);
      },
    },
    onChanged: changed,
  },
  alarms: {
    create: async (name) => parentPort.postMessage({ alarm: name }),
    clear: async () => true,
    onAlarm: event(),
  },
  runtime: { onMessage: event(), onStartup: event() },
};
// The largest heap the background used, reported as it goes.
let peak = 0;
globalThis.setInterval(() => {
  peak = Math.max(peak, getHeapStatistics().used_heap_size);
  parentPort.postMessage({ heap: peak });
}, 50).unref();
await import(bundle);
