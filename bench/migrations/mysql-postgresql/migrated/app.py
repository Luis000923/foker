import os

import psycopg
from flask import Flask, jsonify, request
from psycopg.rows import dict_row

app = Flask(__name__)


def connect():
    return psycopg.connect(os.environ["TARGET"], row_factory=dict_row, autocommit=True)


def member(row):
    return {**row, "active": bool(row["active"]), "balance": str(row["balance"]), "joined": str(row["joined"] or "")}


@app.get("/members")
def members():
    with connect() as db, db.cursor() as cursor:
        cursor.execute(
            "SELECT * FROM members WHERE unaccent(name) ILIKE unaccent(%s) ORDER BY id",
            (f"%{request.args.get('q', '')}%",),
        )
        return jsonify([member(row) for row in cursor.fetchall()])


@app.get("/totals")
def totals():
    with connect() as db, db.cursor() as cursor:
        cursor.execute(
            "SELECT m.name, COALESCE(SUM(p.amount), 0) AS total FROM members m "
            "LEFT JOIN payments p ON p.member_id = m.id GROUP BY m.id ORDER BY m.id"
        )
        return jsonify([{"name": row["name"], "total": f"{row['total']:.2f}"} for row in cursor.fetchall()])


@app.post("/members")
def join():
    data = request.get_json()
    with connect() as db, db.cursor() as cursor:
        try:
            cursor.execute(
                "INSERT INTO members (email, name) VALUES (%s, %s) RETURNING *", (data["email"], data["name"])
            )
        except psycopg.errors.UniqueViolation:
            return jsonify(error="that email is in use"), 409
        return jsonify(member(cursor.fetchone())), 201
