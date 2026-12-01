import prismaPkg from "@prisma/client";
import { execSync } from "child_process";
const { PrismaClient } = prismaPkg;
import { PrismaPg } from "@prisma/adapter-pg";
import pkg from "pg";

const { Pool } = pkg;

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  throw new Error("DATABASE_URL environment variable is not set");
}

function getPoolConfig(urlString) {
  const config = { connectionString: urlString };
  try {
    const parsed = new URL(urlString);
    const sslMode = parsed.searchParams.get("sslmode");
    const sslParam = parsed.searchParams.get("ssl");
    if (
      process.env.DATABASE_SSL === "true" ||
      sslParam === "true" ||
      (sslMode && sslMode !== "disable")
    ) {
      config.ssl = { rejectUnauthorized: false };
    }
  } catch {
    // Fallback to raw connectionString if URL parsing fails
  }
  return config;
}

function getSafeDbTarget(urlString) {
  try {
    const parsed = new URL(urlString);
    const dbName = parsed.pathname.replace(/^\//, "") || "(default)";
    return `${parsed.hostname}:${parsed.port || "5432"}/${dbName}`;
  } catch {
    return "(unparseable DATABASE_URL)";
  }
}

const pool = new Pool(getPoolConfig(connectionString));
pool.on("error", (err) => {
  console.error("Unexpected PostgreSQL pool error:", err.code || "", err.message);
});

const adapter = new PrismaPg(pool);

const basePrisma = new PrismaClient({ adapter });

const prisma = basePrisma.$extends({
  query: {
    async $allOperations({ query, args }) {
      try {
        return await query(args);
      } catch (err) {
        console.error("Query failed. Forcing reconnect...", err.message);
        await basePrisma.$disconnect();
        await basePrisma.$connect();
        return await query(args);
      }
    },
  },
});

async function connectWithRetry(maxRetries = 10) {
  const target = getSafeDbTarget(connectionString);
  console.log(`Connecting to PostgreSQL at ${target}...`);

  let attempt = 0;

  while (attempt < maxRetries) {
    try {
      await pool.query("SELECT 1");
      await basePrisma.$queryRawUnsafe("SELECT 1");
      console.log("Database connected. Running migrations...");
      execSync("npx prisma migrate deploy", { stdio: "inherit" });
      console.log("Migrations complete.");
      return;
    } catch (err) {
      attempt++;
      const details = [err.code, err.message].filter(Boolean).join(": ");
      console.log(`DB not ready (attempt ${attempt}/${maxRetries}):`, details || err);

      const delay = Math.min(2000 * attempt, 10000); // exponential-ish
      await new Promise((res) => setTimeout(res, delay));
    }
  }

  throw new Error("Failed to connect to database after retries");
}

export async function initDB() {
  await connectWithRetry();
}

export default prisma;