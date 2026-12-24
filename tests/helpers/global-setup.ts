// Unit tests need nothing. Database tests read TEST_DATABASE_URL themselves
// and build a fresh database per file (see tests/helpers/db.ts).
export default function setup() {
  if (!process.env.TEST_DATABASE_URL) {
    console.warn(
      "\nTEST_DATABASE_URL is not set: the database tests (worker claims, retries, token refresh, RLS) will be SKIPPED.\n" +
        "Point it at a throwaway Postgres 15+ superuser connection, e.g. postgres://postgres:postgres@localhost:5432/postgres\n",
    );
  }
}
