/**
 * zod compiles object parsers with `new Function` when eval is allowed, and
 * tests that once with a caught `Function("")`. Our CSP blocks eval, so zod
 * always uses its interpreted parsers, but the test itself still fired a CSP
 * report on every page load (53 % of `[csp-report]` warnings, 2026-11-12).
 * `jitless` skips the test; parsing is unchanged.
 *
 * Set on the global zod shares its config through, not with zod's `config()`:
 * this module runs on every page, and most pages load no zod.
 *
 * Import this module first in `instrumentation-client.ts`: imports run before
 * the importing module's body, and a module imported earlier can parse a zod
 * schema at load time, which runs the test.
 */
Object.assign(globalThis, { __zod_globalConfig: { jitless: true } });

export {};
