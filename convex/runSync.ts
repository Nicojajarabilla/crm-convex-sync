import { action, internalAction, query } from "./_generated/server";
import type { ActionCtx } from "./_generated/server";
import { components, api } from "./_generated/api";

// La config (origin, adminKey, destino) se setea con `setConfig:run` y queda
// guardada en el componente. Si nunca se corrió setConfig, caemos a las env
// vars del deployment:
// CONVEX_SELF_HOSTED_URL=http://localhost:3210
// CONVEX_SELF_HOSTED_ADMIN_KEY=

function requiredEnv(name: string) {
  const value = process.env[name];
  if (!value) {
    throw new Error(
      `Falta configuración: corré "bunx convex run setConfig:run" o seteá la env var ${name}`,
    );
  }
  return value;
}

const TABLAS = ["contactos", "AtributesTypes", "contactAtributes", "messages"];

// Presupuesto de trabajo POR TICK del cron. La idea es que cada tick sea
// corto y acotado: si queda trabajo pendiente, el PRÓXIMO tick lo retoma
// desde el cursor durable. Así no necesitamos `dormir` ni loops eternos.
const MAX_PAGINAS_SNAPSHOT_POR_TICK = 10;
const MAX_LOTES_DELTAS_POR_TICK = 10;

const comp = components.convex_sync_duck.convex_sync_duck;

type ResultadoTabla = {
  tableName: string;
  fase: "snapshot" | "deltas" | "reinicio" | "error";
  filasAplicadas: number;
  pendiente: boolean;
  error?: string;
};

// ===========================================================================
// FASE 1 — SNAPSHOT (list_snapshot)
// Avanza hasta `maxPaginas` páginas del backfill. El cursor durable sólo se
// mueve DESPUÉS de confirmar la escritura en DuckDB. Si no alcanza a terminar,
// devuelve pendiente=true y el próximo tick retoma desde donde quedó.
// ===========================================================================
async function avanzarSnapshot(
  ctx: ActionCtx,
  origin: string,
  adminKey: string,
  tableName: string,
  cursorInicial: string | null,
  maxPaginas: number,
): Promise<{ completo: boolean; filasAplicadas: number }> {
  let cursor: string | null = cursorInicial;
  let filasAplicadas = 0;

  console.log(
    `[${tableName}] snapshot ${
      cursor ? `RETOMANDO desde cursor ${cursor}` : "EMPEZANDO desde cero"
    }`,
  );

  for (let pagina = 0; pagina < maxPaginas; pagina++) {
    const page = await ctx.runAction(comp.leerPaginaSnapshot, {
      origin,
      adminKey,
      tableName,
      cursor,
    });

    // 1) ESCRIBIR el lote en DuckDB (idempotente vía ON CONFLICT _id).
    await ctx.runAction(api.duckWriter.aplicarUpserts, {
      upserts: { [tableName]: page.rows },
    });
    filasAplicadas += page.rows.length;

    // 2) RECIÉN DESPUÉS de confirmar la escritura, avanzamos el cursor.
    if (page.hasMore) {
      await ctx.runMutation(comp.guardarProgresoSnapshot, {
        tableName,
        snapshotCursor: page.cursor,
        snapshotTs: page.snapshot ?? undefined,
        rowsDelta: page.rows.length,
      });
      cursor = page.cursor;
    } else {
      await ctx.runMutation(comp.completarSnapshot, {
        tableName,
        snapshotTs: page.snapshot ?? "0",
        rowsDelta: page.rows.length,
      });
      console.log(
        `[${tableName}] snapshot COMPLETO (snapshotTs=${page.snapshot})`,
      );
      return { completo: true, filasAplicadas };
    }
  }

  console.log(
    `[${tableName}] snapshot EN PROGRESO: presupuesto del tick agotado, ` +
      `retoma el próximo tick desde el cursor ${cursor}`,
  );
  return { completo: false, filasAplicadas };
}

// ===========================================================================
// FASE 2 — DELTAS (document_deltas)
// Drena hasta `maxLotes` lotes de cambios. Cada lote se aplica en DuckDB
// (upserts + deletes) y RECIÉN DESPUÉS se avanza el cursor durable.
// ===========================================================================
async function avanzarDeltas(
  ctx: ActionCtx,
  origin: string,
  adminKey: string,
  tableName: string,
  cursorInicial: string,
  maxLotes: number,
): Promise<{ cambios: number; pendiente: boolean }> {
  let cursor = cursorInicial;
  let cambios = 0;

  for (let lote = 0; lote < maxLotes; lote++) {
    const batch = await ctx.runAction(comp.leerLoteDeltas, {
      origin,
      adminKey,
      tableName,
      cursor,
    });

    // Separamos el lote en upserts (insert/update) y deletes (tombstones).
    const upserts: Array<Record<string, unknown>> = [];
    const deletes: string[] = [];
    for (const cambio of batch.values) {
      if (cambio._deleted === true) {
        deletes.push(String(cambio._id ?? "?"));
      } else {
        upserts.push(cambio);
      }
    }

    // 1) ESCRIBIR el lote en DuckDB: primero upserts, después deletes.
    await ctx.runAction(api.duckWriter.aplicarUpserts, {
      upserts: { [tableName]: upserts },
    });
    await ctx.runAction(api.duckWriter.eliminarFilas, {
      deletes: { [tableName]: deletes },
    });

    // 2) RECIÉN DESPUÉS de confirmar la escritura, avanzamos el cursor.
    await ctx.runMutation(comp.guardarCursorDelta, {
      tableName,
      deltaCursor: batch.cursor,
      rowsDelta: batch.values.length,
    });

    cambios += batch.values.length;
    cursor = batch.cursor;

    // No hay más cambios pendientes: el próximo tick del cron re-consulta.
    if (!batch.hasMore) {
      return { cambios, pendiente: false };
    }
  }

  console.log(
    `[${tableName}] deltas: presupuesto del tick agotado, quedan pendientes`,
  );
  return { cambios, pendiente: true };
}

// ===========================================================================
// TICK DEL CRON (self-heal / watchdog)
// Cada N segundos el cron llama esta función, que por cada tabla decide qué fase corresponde.
// ===========================================================================
async function ejecutarTick(ctx: ActionCtx): Promise<ResultadoTabla[]> {
  // Primero la config durable del componente (setConfig); fallback a env vars.
  const config = await ctx.runQuery(comp.obtenerConfig, {});
  const origin = config?.origin ?? requiredEnv("CONVEX_SELF_HOSTED_URL");
  const adminKey =
    config?.adminKey ?? requiredEnv("CONVEX_SELF_HOSTED_ADMIN_KEY");
  const resultados: ResultadoTabla[] = [];

  for (const tableName of TABLAS) {
    try {
      // Garantiza la fila durable: cubre las tablas registradas que NUNCA
      // empezaron el snapshot (idempotente).
      await ctx.runMutation(comp.asegurarFila, { tableName });
      const estado = await ctx.runQuery(comp.obtenerEstado, { tableName });
      if (!estado) {
        continue;
      }

      if (estado.lastError) {
        console.log(
          `[${tableName}] reintentando tras error previo: ${estado.lastError}`,
        );
      }

      // ----- FASE 1: snapshot pendiente o interrumpido -----
      if (estado.snapshotEstado !== "completo") {
        const r = await avanzarSnapshot(
          ctx,
          origin,
          adminKey,
          tableName,
          estado.snapshotCursor ?? null,
          MAX_PAGINAS_SNAPSHOT_POR_TICK,
        );
        resultados.push({
          tableName,
          fase: "snapshot",
          filasAplicadas: r.filasAplicadas,
          pendiente: !r.completo,
        });
        continue;
      }

      // ----- Self-heal: snapshot completo pero cursor de deltas PERDIDO -----
      const deltaCursor = estado.deltaCursor ?? estado.snapshotTs;
      if (!deltaCursor) {
        console.warn(
          `[${tableName}] cursor de deltas PERDIDO: se fuerza re-snapshot`,
        );
        await ctx.runMutation(comp.reiniciarSnapshot, { tableName });
        resultados.push({
          tableName,
          fase: "reinicio",
          filasAplicadas: 0,
          pendiente: true,
        });
        continue;
      }

      // ----- FASE 2: stream incremental de deltas -----
      const r = await avanzarDeltas(
        ctx,
        origin,
        adminKey,
        tableName,
        deltaCursor,
        MAX_LOTES_DELTAS_POR_TICK,
      );
      resultados.push({
        tableName,
        fase: "deltas",
        filasAplicadas: r.cambios,
        pendiente: r.pendiente,
      });
    } catch (error) {
      // NO avanzamos cursores y NO cortamos el tick: registramos el error,
      // seguimos con las demás tablas y el próximo tick reintenta solo.
      console.error(`[${tableName}] error en el tick:`, error);
      await ctx.runMutation(comp.registrarError, {
        tableName,
        error: String(error),
      });
      resultados.push({
        tableName,
        fase: "error",
        filasAplicadas: 0,
        pendiente: true,
        error: String(error),
      });
    }
  }

  const conTrabajo = resultados.filter((r) => r.filasAplicadas > 0);
  if (conTrabajo.length > 0) {
    console.log(
      "tick:",
      conTrabajo
        .map((r) => `${r.tableName}=${r.filasAplicadas} (${r.fase})`)
        .join(", "),
    );
  }
  return resultados;
}

// La función que llama el cron cada N segundos.
export const tickSync = internalAction({
  args: {},
  handler: async (ctx): Promise<ResultadoTabla[]> => {
    return await ejecutarTick(ctx);
  },
});

// Disparo manual de UN tick (útil para demos/tests):
//   bunx convex run runSync:correrSync
export const correrSync = action({
  args: {},
  handler: async (ctx): Promise<ResultadoTabla[]> => {
    return await ejecutarTick(ctx);
  },
});

export const verEstado = query({
  args: {},
  handler: async (ctx) => {
    return await ctx.runQuery(
      components.convex_sync_duck.convex_sync_duck.estado,
      {},
    );
  },
});
