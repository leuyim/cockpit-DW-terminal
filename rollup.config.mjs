import resolve from "@rollup/plugin-node-resolve";
import commonjs from "@rollup/plugin-commonjs";
import terser from "@rollup/plugin-terser";

export default {
  input: "src/app.js",
  output: {
    file: "dw-terminal/dist/dw-terminal.min.js",
    format: "iife",
    name: "CockpitDWTerminal",
    sourcemap: false,
    intro: "/* cockpit-DW-terminal v1.3.0 | MIT License | Developed by Dim Works (https://www.dimworks.org) */",
  },
  plugins: [
    resolve({ browser: true, preferBuiltins: false }),
    commonjs(),
    terser({
      format: { comments: false },
    }),
  ],
  onwarn(warning, warn) {
    if (warning.code === "CIRCULAR_DEPENDENCY") return;
    warn(warning);
  },
};
