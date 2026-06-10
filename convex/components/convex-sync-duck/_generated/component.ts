/* eslint-disable */
/**
 * Generated `ComponentApi` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type { FunctionReference } from "convex/server";

/**
 * A utility for referencing a Convex component's exposed API.
 *
 * Useful when expecting a parameter like `components.myComponent`.
 * Usage:
 * ```ts
 * async function myFunction(ctx: QueryCtx, component: ComponentApi) {
 *   return ctx.runQuery(component.someFile.someQuery, { ...args });
 * }
 * ```
 */
export type ComponentApi<Name extends string | undefined = string | undefined> =
  {
    convex_sync_duck: {
      asegurarFila: FunctionReference<
        "mutation",
        "internal",
        { tableName: string },
        any,
        Name
      >;
      completarSnapshot: FunctionReference<
        "mutation",
        "internal",
        { rowsDelta?: number; snapshotTs: string; tableName: string },
        any,
        Name
      >;
      estado: FunctionReference<"query", "internal", {}, any, Name>;
      guardarCursorDelta: FunctionReference<
        "mutation",
        "internal",
        { deltaCursor: string; rowsDelta?: number; tableName: string },
        any,
        Name
      >;
      guardarProgresoSnapshot: FunctionReference<
        "mutation",
        "internal",
        {
          rowsDelta?: number;
          snapshotCursor: string | null;
          snapshotTs?: string;
          tableName: string;
        },
        any,
        Name
      >;
      leerLoteDeltas: FunctionReference<
        "action",
        "internal",
        { adminKey: string; cursor: string; origin: string; tableName: string },
        any,
        Name
      >;
      leerPaginaSnapshot: FunctionReference<
        "action",
        "internal",
        {
          adminKey: string;
          cursor?: string | null;
          origin: string;
          tableName: string;
        },
        any,
        Name
      >;
      obtenerConfig: FunctionReference<"query", "internal", {}, any, Name>;
      obtenerEstado: FunctionReference<
        "query",
        "internal",
        { tableName: string },
        any,
        Name
      >;
      registrarError: FunctionReference<
        "mutation",
        "internal",
        { error: string; tableName: string },
        any,
        Name
      >;
      reiniciarSnapshot: FunctionReference<
        "mutation",
        "internal",
        { tableName: string },
        any,
        Name
      >;
      setConfig: FunctionReference<
        "mutation",
        "internal",
        {
          adminKey: string;
          destino: "duckdb" | "motherduck";
          duckdbPath?: string | null;
          motherduckDb?: string | null;
          motherduckToken?: string | null;
          origin: string;
        },
        any,
        Name
      >;
    };
  };
