import { pool } from "./db.js";

const { rows } = await pool.query(
    "SELECT count(*)::int AS pending FROM deliveries WHERE status = 'pending'"
);
console.log(`Worker connected. Pending deliveries: ${rows[0].pending}`);