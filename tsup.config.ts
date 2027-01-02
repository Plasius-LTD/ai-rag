import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts", "src/conversation-memory.ts", "src/source-journal.ts", "src/idle-memory.ts"],
  dts: true,
  sourcemap: true,
  clean: true,
  format: ["esm", "cjs"],
  target: "es2022",
});
