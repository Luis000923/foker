import os

import pymysql
from flask import Flask, jsonify, request

app = Flask(__name__)


def connect():
    return pymysql.connect(
        host="127.0.0.1",
        port=int(os.environ["DEMO_DB_PORT"]),
        user="root",
        password=os.environ["DEMO_DB_PASSWORD"],
        database="club",
        charset="utf8mb4",
        cursorclass=pymysql.cursors.DictCursor,
        autocommit=True,
    )


def member(row):
    return {**row, "active": bool(row["active"]), "balance": str(row["balance"]), "joined": str(row["joined"] or "")}


@app.get("/members")
def members():
    with connect() as db, db.cursor() as cursor:
        cursor.execute("SELECT * FROM members WHERE name LIKE %s ORDER BY id", (f"%{request.args.get('q', '')}%",))
        return jsonify([member(row) for row in cursor.fetchall()])


@app.get("/totals")
def totals():
    with connect() as db, db.cursor() as cursor:
        cursor.execute(
            "SELECT m.name, IFNULL(SUM(p.amount), 0) AS total FROM members m "
            "LEFT JOIN payments p ON p.member_id = m.id GROUP BY m.id ORDER BY m.id"
        )
        return jsonify([{"name": row["name"], "total": f"{row['total']:.2f}"} for row in cursor.fetchall()])


@app.post("/members")
def join():
    data = request.get_json()
    with connect() as db, db.cursor() as cursor:
        try:
            cursor.execute("INSERT INTO members (email, name) VALUES (%s, %s)", (data["email"], data["name"]))
        except pymysql.err.IntegrityError:
            return jsonify(error="that email is in use"), 409
        cursor.execute("SELECT * FROM members WHERE id = %s", (cursor.lastrowid,))
        return jsonify(member(cursor.fetchone())), 201
