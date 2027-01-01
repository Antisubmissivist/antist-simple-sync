import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  // The directory's review looks at the plugin and at the server.
  globalIgnores(["node_modules", "dist", "main.js", "server/make-code.mjs", "server/.wrangler", "test", "eslint.config.mjs", "esbuild.config.mjs"]),
  ...obsidianmd.configs.recommended,
  { languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } },
]);
