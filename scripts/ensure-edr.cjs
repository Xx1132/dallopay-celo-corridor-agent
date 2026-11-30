/**
 * Work around npm's optional-dependency bug (npm/cli#4828).
 *
 * Hardhat 2.28 runs on @nomicfoundation/edr, whose native addon ships as an *optional* platform
 * package (`@nomicfoundation/edr-linux-x64-gnu`, `…-darwin-arm64`, …). On a clean `npm ci` npm
 * sometimes skips that package, and then `hardhat test` dies with "Cannot find native binding".
 * This script runs after install and fetches the one binary this machine needs if it is absent.
 *
 * It is a no-op when the platform package is present, on unsupported platforms, and when
 * DALLOPAY_SKIP_POSTINSTALL=1 is set (which is how it avoids recursing into itself).
 */
const { execFileSync } = require("node:child_process");
const { existsSync, readFileSync } = require("node:fs");
const { join } = require("node:path");

if (process.env.DALLOPAY_SKIP_POSTINSTALL === "1") process.exit(0);

const PLATFORM_PACKAGES = {
  "linux-x64": "edr-linux-x64-gnu",
  "linux-arm64": "edr-linux-arm64-gnu",
  "darwin-x64": "edr-darwin-x64",
  "darwin-arm64": "edr-darwin-arm64",
  "win32-x64": "edr-win32-x64-msvc",
};

const modules = join(__dirname, "..", "node_modules", "@nomicfoundation");
const edrDir = join(modules, "edr");
if (!existsSync(edrDir)) process.exit(0); // hardhat is not installed: nothing to fix

const name = PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
if (!name) process.exit(0);

// The platform package's own directory is the check that matters: edr loads the binding lazily, so
// requiring @nomicfoundation/edr can succeed while the native addon is absent.
if (existsSync(join(modules, name))) process.exit(0);

let version;
try {
  // Read the file rather than require() it: edr's "exports" map does not expose package.json.
  version = JSON.parse(readFileSync(join(edrDir, "package.json"), "utf8")).optionalDependencies?.[
    `@nomicfoundation/${name}`
  ];
} catch {
  process.exit(0);
}
if (!version) process.exit(0);

console.log(`[ensure-edr] Hardhat's native binding is missing; installing @nomicfoundation/${name}@${version}`);
try {
  execFileSync("npm", ["install", "--no-save", "--no-audit", "--no-fund", `@nomicfoundation/${name}@${version}`], {
    stdio: "inherit",
    env: { ...process.env, DALLOPAY_SKIP_POSTINSTALL: "1" },
  });
} catch {
  console.warn("[ensure-edr] could not install it. Contract tests need it: run `npm install --include=optional`.");
  process.exit(0);
}
console.log(
  existsSync(join(modules, name))
    ? "[ensure-edr] native binding installed"
    : "[ensure-edr] still missing — run `npm install --include=optional`"
);
