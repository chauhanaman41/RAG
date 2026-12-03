import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(scriptDir, "..", "public");
fs.mkdirSync(publicDir, { recursive: true });

const pdfjsRoot = path.dirname(require.resolve("pdfjs-dist/package.json"));
fs.copyFileSync(
  path.join(pdfjsRoot, "build", "pdf.worker.min.mjs"),
  path.join(publicDir, "pdf.worker.min.mjs")
);
fs.cpSync(path.join(pdfjsRoot, "cmaps"), path.join(publicDir, "cmaps"), { recursive: true });
fs.cpSync(path.join(pdfjsRoot, "standard_fonts"), path.join(publicDir, "standard_fonts"), {
  recursive: true
});
