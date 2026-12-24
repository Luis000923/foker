# Data

Foker does not run anything on a database. Never connect to production, delete tables, overwrite a database or use
real credentials. Changing real data needs a separate and explicit permission.

If the engine stays, the new code reads the existing schema. Do not let the framework create or alter tables, and
check that it did not.

To change the engine:
1. Export only the schema of the original and list each column with its new type. Look at: automatic ids, unsigned
   numbers, booleans stored as numbers, `ENUM`, zero dates, time zones, decimals, text length, collation (upper case
   and accents in searches and unique keys), JSON, and empty text against `NULL`.
2. Write scripts that a person can read, and run them on an empty local database with synthetic rows that include the
   difficult values.
3. Compare the number of rows, minimum, maximum and sum of each numeric column, null values, orphan rows for each
   relation, and a sample of complete rows. Check that the next automatic id is higher than the last one.
4. Review the queries: quotes, `LIMIT`, dates, `GROUP BY`, upper case and insert-or-update differ between engines.
5. Write what cannot be undone. Going back needs a backup that somebody has restored once, and a decision about the
   rows written after the change.
