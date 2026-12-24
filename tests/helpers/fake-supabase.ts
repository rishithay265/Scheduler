// A stand-in for a Supabase client in unit tests: each table answers with
// fixed rows whatever filters are chained, and rpc() calls are recorded.
// Filtering is the database's job and is covered by the database tests.
// Every chained call is recorded, so a test can check what was written.

type Rows = Record<string, unknown>[];

export function fakeSupabase(tables: Record<string, Rows>, rpcResults: Record<string, unknown> = {}) {
  const rpcCalls: { name: string; args: unknown }[] = [];
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  const client = {
    from: (table: string) => {
      const rows = tables[table] ?? [];
      const target: Record<string, unknown> = {
        then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null, count: rows.length }).then(resolve),
        maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
        single: async () => ({ data: rows[0] ?? null, error: null }),
      };
      const proxy: unknown = new Proxy(target, {
        get: (t, prop) =>
          prop in t
            ? t[prop as string]
            : (...args: unknown[]) => {
                calls.push({ table, method: String(prop), args });
                return proxy;
              },
      });
      return proxy;
    },
    rpc: async (name: string, args: unknown) => {
      rpcCalls.push({ name, args });
      return { data: rpcResults[name] ?? null, error: null };
    },
  };
  return { client: client as never, rpcCalls, calls };
}
