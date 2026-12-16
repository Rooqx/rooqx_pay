import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Client } from "pg";

/** Real PostgreSQL 16 only; never fall back to a mock or app database. */
export async function startPostgres() {
  const container = await new PostgreSqlContainer("postgres:16").start();
  const databaseUrl = container.getConnectionUri();
  const client = new Client({ connectionString: databaseUrl });
  try {
    await client.connect();
  } catch (error) {
    await container.stop();
    throw error;
  }
  return {
    client,
    databaseUrl,
    async stop() {
      try {
        await client.end();
      } finally {
        await container.stop();
      }
    }
  };
}
