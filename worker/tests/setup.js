// Import this before anything that uses db.js, so tests never touch the real database.
const url = new URL(process.env.DATABASE_URL);
url.pathname = "/hookline_test";
process.env.DATABASE_URL = url.toString();
