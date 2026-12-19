import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// Node's test runner loads TypeScript, but it does not map a .js specifier onto
// the sibling .ts file the way TypeScript's bundler resolution does.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (
      context.parentURL
      && (specifier.startsWith("./") || specifier.startsWith("../"))
      && specifier.endsWith(".js")
    ) {
      const tsPath = join(dirname(fileURLToPath(context.parentURL)), `${specifier.slice(0, -3)}.ts`);
      if (existsSync(tsPath)) {
        return {
          url: pathToFileURL(tsPath).href,
          shortCircuit: true,
        };
      }
    }
    return nextResolve(specifier, context);
  },
});
