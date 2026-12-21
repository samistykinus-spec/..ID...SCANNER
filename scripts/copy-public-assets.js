import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

const publicVendor = join("public", "vendor");
const coreSource = join("node_modules", "tesseract.js-core");
const coreDestination = join(publicVendor, "tesseract-core");

mkdirSync(coreDestination, { recursive: true });

for (const [source, destination] of [
  [join("node_modules", "tesseract.js", "dist", "tesseract.min.js"), join(publicVendor, "tesseract.min.js")],
  [join("node_modules", "tesseract.js", "dist", "worker.min.js"), join(publicVendor, "worker.min.js")],
  [
    join("node_modules", "@tesseract.js-data", "eng", "4.0.0_best_int", "eng.traineddata.gz"),
    join(publicVendor, "eng.traineddata.gz"),
  ],
]) {
  copyFileSync(source, destination);
}

for (const filename of readdirSync(coreSource)) {
  if (/^tesseract-core(?:-[a-z]+)*\.wasm(?:\.js)?$/u.test(filename)) {
    copyFileSync(join(coreSource, filename), join(coreDestination, filename));
  }
}
