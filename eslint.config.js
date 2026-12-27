// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require("eslint-config-expo/flat");

module.exports = defineConfig([
  expoConfig,
  {
    // src/lib/codecs/jpx is a vendored third-party library (pdf.js JPEG 2000 decoder), kept as published.
    ignores: ["dist/*", "src/lib/codecs/jpx/*"],
  }
]);
