// The client's own build for `run.mjs`, with two differences: the voice
// controller is reachable from the page, and with CAMERA_DROP_BASE=<commit>
// the client's source files are read as they were at that commit.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { type Plugin, defineConfig, mergeConfig } from "vite";

import base from "../../../vite.config";

const root = resolve(__dirname, "../../..");
const rev = process.env.CAMERA_DROP_BASE;

const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: root,
    maxBuffer: 64 << 20,
    stdio: ["ignore", "pipe", "ignore"],
  }).toString();

const changed = new Set(
  rev
    ? git("diff", "--name-only", "--relative", rev, "--", "components", "src")
        .split("\n")
        .filter(Boolean)
    : [],
);

function cameraDropRig(): Plugin {
  return {
    name: "camera-drop-rig",
    enforce: "pre",
    load(id) {
      // One language is enough here, and the others are most of the build.
      if (/\/i18n\/catalogs\/(?!en\/).*\/messages\.ts$/.test(id))
        return "export const messages = {};";
      const file = relative(root, id.split("?")[0]);
      const old = changed.has(file) && git("show", `${rev}:./${file}`);
      if (file !== "components/rtc/state.tsx") return old || undefined;
      const code = old || readFileSync(resolve(root, file), "utf8");
      const at = "  voice.setMemberGate(";
      if (code.split(at).length !== 2) throw new Error("rig: hook point moved");
      return code.replace(
        at,
        `  Object.assign(window, { __voice: voice, __state: state });\n${at}`,
      );
    },
  };
}

// Checks and debugging aids of the shipped build, which only cost time here.
const unused = /^(translation-worker-gate|vite-plugin-inspect|solid-devtools)/;
const plugins = base
  .plugins!.flat(9)
  .filter((p) => !(p && "name" in p && unused.test(p.name)));

export default mergeConfig(
  { ...base, plugins },
  defineConfig({
    root,
    plugins: [cameraDropRig()],
    build: { sourcemap: false, reportCompressedSize: false },
  }),
);
