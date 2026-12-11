import { existsSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const PLUGIN_ENTRY_SPECIFIER = "openclaw/plugin-sdk/plugin-entry";
const VIRTUAL_URL = "data:text/javascript," + encodeURIComponent(`
export function definePluginEntry(options) {
  let cachedSchema;
  return {
    id: options.id,
    name: options.name,
    description: options.description,
    ...(options.kind ? { kind: options.kind } : {}),
    ...(options.reload ? { reload: options.reload } : {}),
    get configSchema() {
      if (cachedSchema === undefined) {
        cachedSchema = typeof options.configSchema === "function"
          ? options.configSchema()
          : options.configSchema;
      }
      return cachedSchema;
    },
    register: options.register,
  };
}

export function buildJsonPluginConfigSchema(schema, opts) {
  return {
    jsonSchema: schema,
    ...(opts?.uiHints ? { uiHints: opts.uiHints } : {}),
    safeParse(value) {
      if (value === undefined) {
        return { success: true, data: {} };
      }
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {
          success: false,
          error: { issues: [{ path: [], message: "expected object" }] },
        };
      }
      const allowed = new Set(Object.keys(schema.properties ?? {}));
      const issues = [];
      for (const key of Object.keys(value)) {
        if (schema.additionalProperties === false && !allowed.has(key)) {
          issues.push({ path: [key], message: "unknown property" });
        }
      }
      if (value.width !== undefined && (!Number.isInteger(value.width) || value.width < 20 || value.width > 120)) {
        issues.push({ path: ["width"], message: "width must be an integer 20..120" });
      }
      if (value.layout !== undefined && !["plain", "clauses", "codeshape", "calm"].includes(value.layout)) {
        issues.push({ path: ["layout"], message: "invalid layout" });
      }
      if (issues.length > 0) {
        return { success: false, error: { issues } };
      }
      return { success: true, data: value };
    },
  };
}
`);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== PLUGIN_ENTRY_SPECIFIER) {
      return nextResolve(specifier, context);
    }

    const envRoot = process.env.OPENCLAW_PACKAGE_ROOT?.trim();
    if (envRoot) {
      const candidate = join(envRoot, "dist", "plugin-sdk", "plugin-entry.js");
      if (existsSync(candidate)) {
        return { url: pathToFileURL(candidate).href, shortCircuit: true };
      }
    }

    try {
      return nextResolve(specifier, context);
    } catch {
      return { url: VIRTUAL_URL, shortCircuit: true };
    }
  },
});
