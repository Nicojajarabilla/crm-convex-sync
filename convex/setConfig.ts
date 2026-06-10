import { mutation, query } from "./_generated/server";
import { components } from "./_generated/api";
import { v } from "convex/values";

const comp = components.convex_sync_duck.convex_sync_duck;

// Enmascara secretos para poder loguear/mostrar la config sin filtrarlos.
function enmascarar(valor: string | null | undefined) {
  if (!valor) return null;
  if (valor.length <= 8) return "****";
  return `${valor.slice(0, 4)}…${valor.slice(-4)}`;
}

export const run = mutation({
  args: {
    // Todos opcionales: lo que no venga por args sale de las env vars.
    origin: v.optional(v.string()),
    adminKey: v.optional(v.string()),
    destino: v.optional(v.union(v.literal("duckdb"), v.literal("motherduck"))),
    duckdbPath: v.optional(v.string()),
    motherduckToken: v.optional(v.string()),
    motherduckDb: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const origin = args.origin ?? process.env.CONVEX_SELF_HOSTED_URL;
    const adminKey = args.adminKey ?? process.env.CONVEX_SELF_HOSTED_ADMIN_KEY;
    if (!origin || !adminKey) {
      throw new Error(
        "Falta origin/adminKey: pasalos por args o seteá CONVEX_SELF_HOSTED_URL " +
          "y CONVEX_SELF_HOSTED_ADMIN_KEY (bunx convex env set ...)",
      );
    }

    const duckdbPath =
      args.duckdbPath ?? process.env.DUCKDB_PATH ?? "./local.duckdb";
    const motherduckToken =
      args.motherduckToken ?? process.env.MOTHERDUCK_TOKEN ?? null;
    const motherduckDb =
      args.motherduckDb ?? process.env.MOTHERDUCK_DB ?? "crm_sync";

    // Si no se fuerza el destino, se infiere: hay token => MotherDuck.
    const destino = args.destino ?? (motherduckToken ? "motherduck" : "duckdb");

    await ctx.runMutation(comp.setConfig, {
      origin,
      adminKey,
      destino,
      duckdbPath,
      motherduckToken,
      motherduckDb,
    });

    const resumen = {
      destino,
      origin,
      adminKey: enmascarar(adminKey),
      duckdbPath: destino === "duckdb" ? duckdbPath : null,
      motherduckToken:
        destino === "motherduck" ? enmascarar(motherduckToken) : null,
      motherduckDb: destino === "motherduck" ? motherduckDb : null,
    };
    console.log("setConfig aplicado:", resumen);
    return resumen;
  },
});

// Config vigente con secretos enmascarados (para debuggear sin filtrar nada).
export const ver = query({
  args: {},
  handler: async (ctx) => {
    const config = await ctx.runQuery(comp.obtenerConfig, {});
    if (!config) {
      return { configurado: false as const };
    }
    return {
      configurado: true as const,
      destino: config.destino,
      origin: config.origin,
      adminKey: enmascarar(config.adminKey),
      duckdbPath: config.duckdbPath,
      motherduckToken: enmascarar(config.motherduckToken),
      motherduckDb: config.motherduckDb,
      updatedAt: config.updatedAt,
    };
  },
});
