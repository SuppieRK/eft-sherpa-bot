import { env } from "cloudflare:workers";

export function beforeBatch(action: () => Promise<void>): D1Database {
  let pending = true;
  return new Proxy(env.DB, {
    get(db, key) {
      if (key === "batch")
        return async (statements: D1PreparedStatement[]) => {
          if (pending) {
            pending = false;
            await action();
          }
          return db.batch(statements);
        };
      const value = Reflect.get(db, key);
      return typeof value === "function" ? value.bind(db) : value;
    },
  });
}
