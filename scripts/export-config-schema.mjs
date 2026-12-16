import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { KUTTER_CONFIG_SCHEMA } from "@kutter/config";

const file = resolve(import.meta.dirname,"../config/kutter.schema.v1.json");
const schema = JSON.stringify(KUTTER_CONFIG_SCHEMA, null, 2) + "\n";
if (process.argv.includes("--check")) {
  if (readFileSync(file,"utf8").replace(/\r\n/g, "\n") !== schema) {
    console.error("Config JSON Schema differs from versioned TypeScript schema.");
    process.exit(1);
  }
  console.log("Config JSON Schema is synchronized.");
} else {
  writeFileSync(file,schema);
  console.log("Wrote " + file);
}
