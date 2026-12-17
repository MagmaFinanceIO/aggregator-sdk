import { defineConfig } from "tsup"

export default defineConfig((options) => ({
  entry: {
    index: "./src/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  clean: !options.watch,
  treeshake: true,
  splitting: false,
  target: "es2020",
}))
