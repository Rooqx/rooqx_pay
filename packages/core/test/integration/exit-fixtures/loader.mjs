import { registerHooks } from "node:module";

// Node strips fixture TypeScript; resolve the extensionless imports used by core.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (!specifier.startsWith(".")) throw error;
      for (const suffix of [".ts", "/index.ts"]) {
        try { return nextResolve(specifier + suffix, context); } catch { /* Try the other source shape. */ }
      }
      throw error;
    }
  }
});
