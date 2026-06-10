import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

// Estado del snapshot inicial (backfill) de una tabla.
export const estadoSnapshot = v.union(
  v.literal("pendiente"),
  v.literal("en_progreso"),
  v.literal("completo"),
);

// Destino de escritura del sync: DuckDB local (archivo) o MotherDuck (cloud).
export const destinoSync = v.union(
  v.literal("duckdb"),
  v.literal("motherduck"),
);

export default defineSchema({
  // Configuración del componente (fila ÚNICA). La setea el usuario del
  // componente vía `setConfig` y la leen el orquestador y el writer.
  // Permite cambiar de DuckDB local a MotherDuck sin tocar código.
  syncConfig: defineTable({
    // Origen Convex del que se exporta (streaming export).
    origin: v.string(),
    adminKey: v.string(),

    // Destino: "duckdb" (archivo local) o "motherduck" (cloud).
    destino: destinoSync,

    // Sólo para destino "duckdb": ruta del archivo (ej: ./local.duckdb).
    duckdbPath: v.optional(v.union(v.string(), v.null())),

    // Sólo para destino "motherduck": token y nombre de la base.
    motherduckToken: v.optional(v.union(v.string(), v.null())),
    motherduckDb: v.optional(v.union(v.string(), v.null())),

    updatedAt: v.number(),
  }),

  // Cursor durable: la "evidencia" persistente de dónde empezar o retomar el
  // sync de cada tabla, para NO reconstruir el destino desde cero y cumplir con
  // la idempotencia. Hay una sola fila por tabla sincronizada.
  cursorDurable: defineTable({
    tableName: v.string(),

    // Estado del snapshot inicial de esta tabla.
    snapshotEstado: estadoSnapshot,

    // Cursor de paginación de list_snapshot, para retomar el backfill a mitad
    // de camino. null/undefined => arrancar desde la primera página.
    snapshotCursor: v.optional(v.union(v.string(), v.null())),

    // snapshotTs (entero de 64 bits como STRING) que devuelve list_snapshot.
    // Es el cursor inicial de document_deltas una vez completado el snapshot.
    snapshotTs: v.optional(v.string()),

    // Cursor durable del stream incremental. Solo avanza
    // DESPUÉS de confirmar la escritura del lote en el destino.
    deltaCursor: v.optional(v.string()),

    // Observabilidad: filas aplicadas en destino, último error y timestamp.
    rowsApplied: v.number(),
    lastError: v.optional(v.union(v.string(), v.null())),
    updatedAt: v.number(),
  }).index("by_table", ["tableName"]),
});
