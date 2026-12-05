// Loaded before every test file (see the "test" script in package.json).
//
// The tests run on the simulated ledger with the defaults in src/config.ts. An operator's .env
// (live network, confirmation count, wallet addresses) must not leak into them: with a mainnet .env
// present, half the suite failed on "2 confirmations required". src/config.ts loads dotenv on
// import, and dotenv reads DOTENV_CONFIG_PATH, so point it at a file that does not exist.
process.env.DOTENV_CONFIG_PATH = "test/.env.not-loaded";
