import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, "..");

export function loadChainConfig() {
  const raw = fs.readFileSync(path.join(ROOT_DIR, "config/robinhood-4663.json"), "utf8");
  return JSON.parse(raw);
}
