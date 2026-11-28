// One-time copy of all data from the OLD On the Spot database into the current one.
// Runs only when OLD_DATABASE_URL is set, and only once (it leaves a marker in settings).
// After it says "Migration finished", remove OLD_DATABASE_URL from Render.
const { Pool } = require('pg');

// parents before children, so foreign keys are satisfied
const TABLES = [
  'users', 'categories', 'products', 'print_prices', 'print_extras',
  'sales', 'sale_items', 'settings', 'online_orders', 'order_files', 'online_order_items',
];
const MARKER = 'migrated_from_old_db';

async function columnsOf(client, table, schema) {
  const { rows } = await client.query(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name = $1 AND table_schema = $2 ORDER BY ordinal_position`,
    [table, schema]
  );
  return rows.map(r => r.column_name);
}

async function migrateFromOld(pool, newSchema) {
  const oldUrl = process.env.OLD_DATABASE_URL;
  if (!oldUrl) return;

  const done = await pool.query('SELECT 1 FROM settings WHERE key = $1', [MARKER]);
  if (done.rows.length) {
    console.log('Migration already done earlier. You can remove OLD_DATABASE_URL from Render.');
    return;
  }

  const useSSL = !/localhost|127\.0\.0\.1/.test(oldUrl);
  const old = new Pool({ connectionString: oldUrl, ssl: useSSL ? { rejectUnauthorized: false } : false });
  const client = await pool.connect();
  try {
    // find which schema the old tables live in (normally "public")
    const s = await old.query(
      `SELECT table_schema FROM information_schema.tables WHERE table_name = 'products'
       ORDER BY (table_schema = 'public') DESC LIMIT 1`
    );
    if (!s.rows.length) { console.log('Migration: no products table in the old database. Nothing copied.'); return; }
    const oldSchema = s.rows[0].table_schema;

    await client.query('BEGIN');
    await client.query(`TRUNCATE ${TABLES.join(', ')}, sessions RESTART IDENTITY CASCADE`);

    for (const t of TABLES) {
      const oldCols = await columnsOf(old, t, oldSchema);
      if (!oldCols.length) { console.log(`Migration: ${t} not in old database, skipped.`); continue; }
      const newCols = await columnsOf(client, t, newSchema);
      const cols = oldCols.filter(c => newCols.includes(c));
      const colList = cols.map(c => `"${c}"`).join(', ');
      const batch = ['order_files', 'products'].includes(t) ? 20 : 200; // big BYTEA rows → small batches

      let copied = 0, offset = 0;
      for (;;) {
        const { rows } = await old.query(
          `SELECT ${colList} FROM "${oldSchema}"."${t}" ORDER BY 1 LIMIT ${batch} OFFSET ${offset}`
        );
        if (!rows.length) break;
        const values = [];
        const tuples = rows.map((r, i) => {
          cols.forEach(c => values.push(r[c]));
          return '(' + cols.map((_, j) => `$${i * cols.length + j + 1}`).join(', ') + ')';
        });
        await client.query(`INSERT INTO ${t} (${colList}) VALUES ${tuples.join(', ')}`, values);
        copied += rows.length; offset += rows.length;
      }

      if (newCols.includes('id')) {
        await client.query(
          `SELECT setval(pg_get_serial_sequence('${newSchema}.${t}', 'id'),
                         COALESCE((SELECT MAX(id) FROM ${t}), 1),
                         (SELECT MAX(id) FROM ${t}) IS NOT NULL)`
        );
      }
      console.log(`Migration: ${t} → ${copied} rows`);
    }

    await client.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING', [MARKER, new Date().toISOString()]);
    await client.query('COMMIT');
    console.log('Migration finished ✅  Now remove OLD_DATABASE_URL from Render (and you can delete the old database).');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Migration failed, nothing was changed:', e.message);
  } finally {
    client.release();
    await old.end().catch(() => {});
  }
}

module.exports = { migrateFromOld };
