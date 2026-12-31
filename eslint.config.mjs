import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  // The plugin is what runs in Obsidian. The server and the tests run elsewhere.
  globalIgnores(["node_modules", "dist", "main.js", "server", "test", "eslint.config.mjs", "esbuild.config.mjs"]),
  ...obsidianmd.configs.recommended,
  { languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } } },
]);
