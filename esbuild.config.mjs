import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { build } from "esbuild";

const banner = `/*
Antist Simple Sync. Copyright (c) 2027 Antist. MIT License.
Source: https://github.com/Antisubmissivist/antist-simple-sync

This file includes QR Code Generator for JavaScript.
Copyright (c) 2009 Kazuhiko Arase. URL: http://www.d-project.com/
Licensed under the MIT license: http://www.opensource.org/licenses/mit-license.php
The word 'QR Code' is a registered trademark of DENSO WAVE INCORPORATED.

Permission is hereby granted, free of charge, to any person obtaining a copy of this software and
associated documentation files (the "Software"), to deal in the Software without restriction,
including without limitation the rights to use, copy, modify, merge, publish, distribute,
sublicense, and/or sell copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions: The above copyright notice and this
permission notice shall be included in all copies or substantial portions of the Software.
THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT
NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
*/`;

// What the plugin puts into the person's own Cloudflare account, see src/plugin/cloudflare.ts.
const server = await build({
  entryPoints: ["server/worker.ts"],
  bundle: true,
  format: "esm",
  target: "es2022",
  minify: true,
  external: ["cloudflare:workers"],
  write: false,
});
const { compatibility_date, durable_objects, migrations: [{ tag, ...step }] } = JSON.parse(readFileSync("server/wrangler.jsonc", "utf8"));
const program = {
  code: server.outputFiles[0].text,
  compatibility_date,
  bindings: durable_objects.bindings.map((b) => ({ type: "durable_object_namespace", ...b })),
  migrations: { new_tag: tag, steps: [step] },
};

await build({
  entryPoints: ["src/plugin/main.ts"],
  bundle: true,
  format: "cjs",
  target: "es2021",
  external: ["obsidian"],
  loader: { ".md": "text" },
  define: { PROGRAM: JSON.stringify(program) },
  banner: { js: banner },
  outfile: "main.js",
});
mkdirSync("dist", { recursive: true });
for (const file of ["main.js", "manifest.json"]) copyFileSync(file, `dist/${file}`);
