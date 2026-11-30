import { defineSchema } from "convex/server";
import { connectionTables } from "../../index";

export default defineSchema({ ...connectionTables });
