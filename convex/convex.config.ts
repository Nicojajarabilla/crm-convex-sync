import { defineApp } from "convex/server";
import convexSyncDuck from "./components/convex-sync-duck/convex.config.js";

const app = defineApp();
app.use(convexSyncDuck);
export default app;
