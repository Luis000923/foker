"""Copies the synthetic rows, then compares them. It only reads the original and stops if the destination has rows."""

import os

import psycopg
import pymysql

TABLES = {
    "members": ["id", "email", "name", "plan", "active", "balance", "joined"],
    "payments": ["id", "member_id", "amount", "note"],
}


def plain(row):
    return tuple(int(value) if isinstance(value, bool) else value for value in row)


source = pymysql.connect(
    host="127.0.0.1",
    port=int(os.environ["SOURCE_PORT"]),
    user="root",
    password=os.environ["DEMO_DB_PASSWORD"],
    database="club",
    charset="utf8mb4",
)
with source, psycopg.connect(os.environ["TARGET"]) as target, source.cursor() as read, target.cursor() as write:
    for table, columns in TABLES.items():
        names = ", ".join(columns)
        write.execute(f"SELECT count(*) FROM {table}")
        if write.fetchone()[0]:
            raise SystemExit(f"{table} is not empty in the destination")
        read.execute(f"SELECT {names} FROM {table} ORDER BY id")
        rows = list(read.fetchall())
        for row in rows:
            values = [bool(v) if c == "active" else v for c, v in zip(columns, row, strict=True)]
            write.execute(f"INSERT INTO {table} ({names}) VALUES ({', '.join(['%s'] * len(columns))})", values)
        write.execute(f"SELECT {names} FROM {table} ORDER BY id")
        if [plain(row) for row in write.fetchall()] != rows:
            raise SystemExit(f"{table}: the rows are different")
        # The next automatic id follows the one of the original.
        write.execute(f"SELECT setval(pg_get_serial_sequence('{table}', 'id'), (SELECT max(id) FROM {table}))")
        print(f"{table}: {len(rows)} equal rows")
