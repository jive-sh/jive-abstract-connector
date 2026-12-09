import { defineApp } from "convex/server";
import exampleConnector from "jive-connector-example/convex.config.js";

const app = defineApp();
app.use(exampleConnector);

export default app;
