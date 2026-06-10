import { action, mutation, query } from "./_generated/server"; // del componente, no de la app
import type { QueryCtx } from "./_generated/server";
import { v } from "convex/values";
import { destinoSync } from "./schema";

// Convex usa enteros de 64 bits (nanosegundos) para `snapshot`, `cursor` y `_ts`.
// `JSON.parse` los redondea (Number sólo tiene ~15-16 dígitos de precisión), así
// que ANTES de parsear envolvemos esos campos en comillas para conservarlos como
// string EXACTO. El cursor viaja como string de punta a punta, nunca como number.
function parsearPreservandoEnteros<T = unknown>(texto: string): T {
  const seguro = texto.replace(
    /"(cursor|snapshot|_ts)":\s*(-?\d{16,})/g,
    '"$1":"$2"',
  );
  return JSON.parse(seguro) as T;
}

// ===========================================================================
// CONFIGURACIÓN DEL COMPONENTE
// Fila ÚNICA con origen Convex + destino (DuckDB local o MotherDuck).
// La setea el usuario del componente vía `setConfig`; la leen el orquestador
// (origin/adminKey) y el writer (a qué DuckDB escribir).
// ===========================================================================

// Guarda (upsert) la configuración del sync. Idempotente: llamarla de nuevo
// reemplaza la config anterior.
export const setConfig = mutation({
  args: {
    origin: v.string(),
    adminKey: v.string(),
    destino: destinoSync,
    duckdbPath: v.optional(v.union(v.string(), v.null())),
    motherduckToken: v.optional(v.union(v.string(), v.null())),
    motherduckDb: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    if (args.destino === "motherduck" && !args.motherduckToken) {
      throw new Error(
        "destino=motherduck requiere motherduckToken (MOTHERDUCK_TOKEN)",
      );
    }

    const campos = {
      origin: args.origin,
      adminKey: args.adminKey,
      destino: args.destino,
      duckdbPath: args.duckdbPath ?? null,
      motherduckToken: args.motherduckToken ?? null,
      motherduckDb: args.motherduckDb ?? null,
      updatedAt: Date.now(),
    };

    const existente = await ctx.db.query("syncConfig").first();
    if (existente) {
      await ctx.db.patch(existente._id, campos);
      return existente._id;
    }
    return await ctx.db.insert("syncConfig", campos);
  },
});

// Devuelve la configuración vigente (o null si nunca se llamó a setConfig).
export const obtenerConfig = query({
  args: {},
  handler: async (ctx) => {
    const config = await ctx.db.query("syncConfig").first();
    if (!config) return null;
    return {
      origin: config.origin,
      adminKey: config.adminKey,
      destino: config.destino,
      duckdbPath: config.duckdbPath ?? null,
      motherduckToken: config.motherduckToken ?? null,
      motherduckDb: config.motherduckDb ?? null,
      updatedAt: config.updatedAt,
    };
  },
});

// ===========================================================================
// CURSOR DURABLE
// Estado persistente del sync por tabla. Es la fuente de verdad sobre dónde
// empezar/retomar: posición del cursor (snapshot y delta) + estado del snapshot.
// ===========================================================================

async function filaDe(ctx: QueryCtx, tableName: string) {
  return await ctx.db
    .query("cursorDurable")
    .withIndex("by_table", (q) => q.eq("tableName", tableName))
    .unique();
}

// Lee el estado durable de UNA tabla (o null si nunca se registró).
export const obtenerEstado = query({
  args: { tableName: v.string() },
  handler: async (ctx, args) => {
    const fila = await filaDe(ctx, args.tableName);
    if (!fila) return null;
    return {
      tableName: fila.tableName,
      snapshotEstado: fila.snapshotEstado,
      snapshotCursor: fila.snapshotCursor ?? null,
      snapshotTs: fila.snapshotTs ?? null,
      deltaCursor: fila.deltaCursor ?? null,
      rowsApplied: fila.rowsApplied,
      lastError: fila.lastError ?? null,
      updatedAt: fila.updatedAt,
    };
  },
});

// Estado observable de TODAS las tablas (para debuggear el sync).
export const estado = query({
  args: {},
  handler: async (ctx) => {
    const filas = await ctx.db.query("cursorDurable").collect();
    return filas.map((f) => ({
      tableName: f.tableName,
      initialSync:
        f.snapshotEstado === "completo"
          ? "done"
          : f.snapshotEstado === "en_progreso"
            ? "running"
            : "pending",
      // Cursor "vigente": el de deltas si ya snapshoteamos, si no el de paginación.
      lastCursor:
        f.snapshotEstado === "completo"
          ? (f.deltaCursor ?? null)
          : (f.snapshotCursor ?? null),
      snapshotTs: f.snapshotTs ?? null,
      rowsApplied: f.rowsApplied,
      lastError: f.lastError ?? null,
      updatedAt: f.updatedAt,
    }));
  },
});

// Garantiza que exista la fila durable de la tabla (idempotente).
export const asegurarFila = mutation({
  args: { tableName: v.string() },
  handler: async (ctx, args) => {
    const fila = await filaDe(ctx, args.tableName);
    if (fila) return fila._id;
    return await ctx.db.insert("cursorDurable", {
      tableName: args.tableName,
      snapshotEstado: "pendiente",
      snapshotCursor: null,
      rowsApplied: 0,
      lastError: null,
      updatedAt: Date.now(),
    });
  },
});

// Avanza el cursor de paginación del snapshot DESPUÉS de escribir una página.
// El snapshot queda "en_progreso".
export const guardarProgresoSnapshot = mutation({
  args: {
    tableName: v.string(),
    snapshotCursor: v.union(v.string(), v.null()),
    snapshotTs: v.optional(v.string()),
    rowsDelta: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const fila = await filaDe(ctx, args.tableName);
    if (!fila) {
      throw new Error(`cursorDurable: no existe fila para ${args.tableName}`);
    }
    await ctx.db.patch(fila._id, {
      snapshotEstado: "en_progreso",
      snapshotCursor: args.snapshotCursor,
      snapshotTs: args.snapshotTs ?? fila.snapshotTs,
      rowsApplied: fila.rowsApplied + (args.rowsDelta ?? 0),
      lastError: null,
      updatedAt: Date.now(),
    });
  },
});

// Marca el snapshot como COMPLETO y deja listo el cursor inicial de deltas
// (el snapshotTs). Se llama DESPUÉS de escribir la última página.
export const completarSnapshot = mutation({
  args: {
    tableName: v.string(),
    snapshotTs: v.string(),
    rowsDelta: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const fila = await filaDe(ctx, args.tableName);
    if (!fila) {
      throw new Error(`cursorDurable: no existe fila para ${args.tableName}`);
    }
    await ctx.db.patch(fila._id, {
      snapshotEstado: "completo",
      snapshotCursor: null,
      snapshotTs: args.snapshotTs,
      // Si nunca arrancaron los deltas, el cursor inicial ES el snapshotTs.
      deltaCursor: fila.deltaCursor ?? args.snapshotTs,
      rowsApplied: fila.rowsApplied + (args.rowsDelta ?? 0),
      lastError: null,
      updatedAt: Date.now(),
    });
  },
});

// Avanza el cursor de deltas DESPUÉS de aplicar un lote en el destino.
export const guardarCursorDelta = mutation({
  args: {
    tableName: v.string(),
    deltaCursor: v.string(),
    rowsDelta: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const fila = await filaDe(ctx, args.tableName);
    if (!fila) {
      throw new Error(`cursorDurable: no existe fila para ${args.tableName}`);
    }
    await ctx.db.patch(fila._id, {
      deltaCursor: args.deltaCursor,
      rowsApplied: fila.rowsApplied + (args.rowsDelta ?? 0),
      lastError: null,
      updatedAt: Date.now(),
    });
  },
});

// Registra el último error transitorio (no toca cursores).
export const registrarError = mutation({
  args: { tableName: v.string(), error: v.string() },
  handler: async (ctx, args) => {
    const fila = await filaDe(ctx, args.tableName);
    if (!fila) return;
    await ctx.db.patch(fila._id, {
      lastError: args.error,
      updatedAt: Date.now(),
    });
  },
});

// Fuerza un re-snapshot completo: borra cursores y vuelve a "pendiente".
// Útil cuando el destino se borró a mano o cambió el tipo de una columna.
export const reiniciarSnapshot = mutation({
  args: { tableName: v.string() },
  handler: async (ctx, args) => {
    const fila = await filaDe(ctx, args.tableName);
    if (!fila) {
      await ctx.db.insert("cursorDurable", {
        tableName: args.tableName,
        snapshotEstado: "pendiente",
        snapshotCursor: null,
        rowsApplied: 0,
        lastError: null,
        updatedAt: Date.now(),
      });
      return;
    }
    await ctx.db.patch(fila._id, {
      snapshotEstado: "pendiente",
      snapshotCursor: null,
      snapshotTs: undefined,
      deltaCursor: undefined,
      rowsApplied: 0,
      lastError: null,
      updatedAt: Date.now(),
    });
  },
});

// ===========================================================================
// LECTURA DE CONVEX (Streaming Export)
// Acciones granulares: una página de snapshot / un lote de deltas por llamada.
// El orquestador escribe en el destino y RECIÉN DESPUÉS commitea el cursor.
// ===========================================================================

// Lee UNA página de list_snapshot. La primera vez se llama sin cursor.
export const leerPaginaSnapshot = action({
  args: {
    origin: v.string(),
    adminKey: v.string(),
    tableName: v.string(),
    // cursor de paginación de la página anterior; null/undefined = primera página.
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (_ctx, args) => {
    const body: Record<string, unknown> = {
      tableName: args.tableName,
      format: "json",
    };
    if (args.cursor !== null && args.cursor !== undefined) {
      body.cursor = args.cursor;
    }

    const response = await fetch(new URL("/api/list_snapshot", args.origin), {
      method: "POST",
      headers: {
        Authorization: `Convex ${args.adminKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      throw new Error(
        `No se pudo leer ${args.tableName}: ${response.status} ${response.statusText}`,
      );
    }

    // Parseo seguro: `snapshot` (i64) se conserva como string exacto.
    const data = parsearPreservandoEnteros<{
      values?: unknown[];
      hasMore?: boolean;
      cursor?: string | null;
      snapshot?: string | null;
    }>(await response.text());

    const rows = (data.values ?? []) as Array<Record<string, unknown>>;
    console.log(
      `[${args.tableName}] página snapshot: filas=${rows.length} hasMore=${data.hasMore} snapshotTs=${data.snapshot}`,
    );

    return {
      rows,
      cursor: data.cursor ?? null,
      snapshot: data.snapshot ?? null,
      hasMore: data.hasMore === true,
    };
  },
});

// Lee UN lote de document_deltas desde un cursor dado.
// La primera vez después del snapshot, el cursor es el snapshotTs.
// El cursor es un entero de 64 bits que manejamos como STRING; como el endpoint
// lo espera como número JSON, lo inyectamos crudo en el body (sin comillas).
export const leerLoteDeltas = action({
  args: {
    origin: v.string(),
    adminKey: v.string(),
    tableName: v.string(),
    cursor: v.string(),
  },
  handler: async (_ctx, args) => {
    if (!/^-?\d+$/.test(args.cursor)) {
      throw new Error(
        `Cursor inválido para ${args.tableName}: ${args.cursor}`,
      );
    }
    const body = JSON.stringify({
      tableName: args.tableName,
      format: "json",
    }).replace(/}$/, `,"cursor":${args.cursor}}`);

    const response = await fetch(new URL("/api/document_deltas", args.origin), {
      method: "POST",
      headers: {
        Authorization: `Convex ${args.adminKey}`,
        "Content-Type": "application/json",
      },
      body,
    });

    if (!response.ok) {
      throw new Error(
        `No se pudieron leer los deltas de ${args.tableName}: ${response.status} ${response.statusText}`,
      );
    }

    // Parseo seguro: `cursor` (i64) y `_ts` se conservan como string exacto.
    const data = parsearPreservandoEnteros<{
      values?: Array<Record<string, unknown>>;
      hasMore?: boolean;
      cursor?: string | number | null;
    }>(await response.text());

    return {
      values: data.values ?? [],
      hasMore: data.hasMore === true,
      cursor: String(data.cursor),
    };
  },
});
