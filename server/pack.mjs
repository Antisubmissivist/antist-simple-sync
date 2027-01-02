// Packs the program for the cloud together with its settings, as the plugin uploads it: see src/plugin/cloudflare.ts.
import { readFileSync } from "node:fs";
import { build } from "esbuild";

export async function pack(entry = "server/worker.ts") {
  const server = await build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    target: "es2022",
    minify: true,
    external: ["cloudflare:workers"],
    write: false,
  });
  const settings = readFileSync("server/wrangler.jsonc", "utf8").replace(/^\s*\/\/.*$/gm, "");
  const { compatibility_date, durable_objects, vars, migrations: [{ tag, ...step }] } = JSON.parse(settings);
  return {
    code: server.outputFiles[0].text,
    compatibility_date,
    bindings: [
      ...durable_objects.bindings.map((b) => ({ type: "durable_object_namespace", ...b })),
      ...Object.entries(vars).map(([name, text]) => ({ type: "plain_text", name, text })),
    ],
    migrations: { new_tag: tag, steps: [step] },
  };
}
