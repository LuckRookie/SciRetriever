import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import reactHooks from "eslint-plugin-react-hooks";

// HARNESS.md §6: test time limits are at least 20 s. Reports a numeric literal
// below 20000 where Vitest or Playwright reads a limit: vi.waitFor/waitUntil,
// it/test/describe (and their modifiers), hooks, Playwright waits, expect(...)
// assertions, expect.poll and page.setDefault*Timeout. Product option keys
// (timeoutMs, ...), page.waitForTimeout (a sleep) and setTimeout are left alone;
// 0 means "no limit" in Playwright.
const shortLimit = "Literal[raw=/^[0-9]/][value>0][value<20000]";
const timeoutOption = `ObjectExpression > Property[key.name="timeout"] > ${shortLimit}.value`;
const testApi = "/^(it|test|describe)$/";
const modifier =
  "/^(skip|only|todo|concurrent|sequential|fails|shuffle|each|for|skipIf|runIf)$/";
const testCall = `CallExpression:matches(${[
  `[callee.name=${testApi}]`, // it(...)
  `[callee.object.name=${testApi}][callee.property.name=${modifier}]`, // it.skip(...)
  `[callee.object.object.name=${testApi}][callee.object.property.name=${modifier}]`, // it.concurrent.skip(...)
  `[callee.callee.object.name=${testApi}][callee.callee.property.name=${modifier}]`, // it.each(rows)(...)
].join(", ")})`;
const viWait =
  'CallExpression[callee.object.name="vi"][callee.property.name=/^wait(For|Until)$/]';
const playwrightWait =
  'CallExpression[callee.object.name!="vi"][callee.property.name=/^waitFor(Selector|URL|Response|Request|Function|LoadState|Event|Navigation)?$/]';
const assertion = "CallExpression[callee.property.name=/^to[A-Z]/]";
const poll =
  'CallExpression[callee.object.name="expect"][callee.property.name="poll"]';
const defaultTimeout =
  "CallExpression[callee.property.name=/^setDefault(Navigation)?Timeout$/]";
const hook = "CallExpression[callee.name=/^(before|after)(All|Each)$/]";
const testTimeLimits = [
  `${viWait} > ${shortLimit}`,
  `${viWait} > ${timeoutOption}`,
  `${testCall} > ${shortLimit}:nth-child(3)`,
  `${testCall} > ${timeoutOption}`,
  `${hook} > ${shortLimit}`,
  `${playwrightWait} > ${timeoutOption}`,
  `${assertion} > ${timeoutOption}`,
  `${poll} > ${timeoutOption}`,
  `${defaultTimeout} > ${shortLimit}`,
].map((selector) => ({
  selector,
  message:
    "Test time limits are at least 20 s (HARNESS.md §6); use 20_000 or leave the default.",
}));

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "build/**", "sandbox/**"] },
  {
    files: ["scripts/**/*.mjs", "apps/web/*.mjs"],
    languageOptions: {
      globals: {
        Buffer: "readonly",
        process: "readonly",
        URL: "readonly",
      },
    },
  },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["apps/web/src/app/**/*.{ts,tsx}"],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
  {
    files: ["apps/*/test/**", "packages/*/test/**"],
    rules: { "no-restricted-syntax": ["error", ...testTimeLimits] },
  },
);
