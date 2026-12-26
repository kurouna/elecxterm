// バージョンが書かれた場所がすべて一致しているかを確かめる。
//   node scripts/check-version.mjs          ファイルどうしの一致
//   node scripts/check-version.mjs v1.2.3   タグとの一致も
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf-8").replace(/\r\n/g, "\n");
const json = (path) => JSON.parse(read(path));

const versions = {
  "package.json": json("package.json").version,
  "package-lock.json": json("package-lock.json").version,
  "package-lock.json (packages)": json("package-lock.json").packages[""].version,
  "src-tauri/tauri.conf.json": json("src-tauri/tauri.conf.json").version,
  "src-tauri/Cargo.toml": read("src-tauri/Cargo.toml").match(/^\[package\]\n(?:(?!\[).*\n)*?version = "(.+)"$/m)?.[1],
  "src-tauri/Cargo.lock": read("src-tauri/Cargo.lock").match(/name = "elecxterm"\nversion = "(.+)"/)?.[1],
};
const tag = process.argv[2];
if (tag !== undefined) versions[`tag ${tag}`] = tag.replace(/^v/, "");

for (const [where, version] of Object.entries(versions)) console.log(`${version ?? "(not found)"}  ${where}`);
if (new Set(Object.values(versions)).size !== 1 || !versions["package.json"]) {
  console.error("Versions do not match.");
  process.exit(1);
}
