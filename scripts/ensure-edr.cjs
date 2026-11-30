/**
 * Work around npm's optional-dependency bug (npm/cli#4828).
 *
 * Hardhat 2.28 runs on @nomicfoundation/edr, which ships its native addon as an *optional*
 * platform package. On a clean `npm ci` npm sometimes skips that package, and then
 * `hardhat test` dies with "Cannot find native binding". This script runs after install and
 * fetches the one binary this machine needs, if it is missing.
 *
 * It is a no-op when the binding loads, on unsupported platforms, and when
 * DALLOPAY_SKIP_POSTINSTALL=1 is set (which is how it avoids recursing into itself).
 */
const { execFileSync } = require("node:child_process");

if (process.env.DALLOPAY_SKIP_POSTINSTALL === "1") process.exit(0);

function bindingWorks() {
  try {
    require.resolve("@nomicfoundation/edr");
    require("@nomicfoundation/edr");
    return true;
  } catch {
    return false;
  }
}

if (bindingWorks()) process.exit(0);

const PLATFORM_PACKAGES = {
  "linux-x64": "edr-linux-x64-gnu",
  "linux-arm64": "edr-linux-arm64-gnu",
  "darwin-x64": "edr-darwin-x64",
  "darwin-arm64": "edr-darwin-arm64",
  "win32-x64": "edr-win32-x64-msvc",
};

let optional = {};
try {
  optional = require("@nomicfoundation/edr/package.json").optionalDependencies ?? {};
} catch {
  process.exit(0); // edr not installed at all: hardhat is not in use
}

const pkg = PLATFORM_PACKAGES[`${process.platform}-${process.arch}`];
const version = pkg ? optional[`@nomicfoundation/${pkg}`] : undefined;
if (!pkg || !version) process.exit(0);

console.log(`[ensure-edr] installing missing native binding @nomicfoundation/${pkg}@${version}`);
try {
  execFileSync("npm", ["install", "--no-save", "--no-audit", "--no-fund", `@nomicfoundation/${pkg}@${version}`], {
    stdio: "inherit",
    env: { ...process.env, DALLOPAY_SKIP_POSTINSTALL: "1" },
  });
} catch {
  console.warn(
    "[ensure-edr] could not install the binding. Contract tests need it: run `npm install --include=optional`."
  );
}
