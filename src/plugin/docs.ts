// The longer texts. The same files are read here and on GitHub.
import howEn from "../../docs/how.en.md";
import howJa from "../../docs/how.ja.md";
import howZh from "../../docs/how.zh.md";
import termsEn from "../../docs/terms.en.md";
import termsJa from "../../docs/terms.ja.md";
import termsZh from "../../docs/terms.zh.md";

export const REPOSITORY = "https://github.com/Antisubmissivist/antist-simple-sync";

export interface Page { title: string; text: string }
/** The first line of each file is its title. */
const page = (file: string): Page => {
  const end = file.indexOf("\n");
  return { title: file.slice(0, end).replace(/^# /, "").trim(), text: file.slice(end + 1) };
};

/** In the same language as `wordsFor`. */
export function docsFor(language: string): { how: Page; terms: Page } {
  if (language.startsWith("zh")) return { how: page(howZh), terms: page(termsZh) };
  if (language.startsWith("ja")) return { how: page(howJa), terms: page(termsJa) };
  return { how: page(howEn), terms: page(termsEn) };
}
