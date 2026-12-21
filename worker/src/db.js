import pg from "pg";

export const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

// If Postgres restarts, log it instead of crashing the worker.
const logError = (error) => console.error("Database connection lost:", error.message);
pool.on("error", logError);
pool.on("connect", (client) => client.on("error", logError));
