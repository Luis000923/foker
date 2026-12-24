from itertools import count
from typing import Any

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse, RedirectResponse

app = FastAPI()
notes: list[dict[str, Any]] = [
    {"id": 1, "title": "Comprar café", "done": False},
    {"id": 2, "title": "Llamar", "done": True},
]
ids = count(3)


@app.get("/notes")
def index(done: str | None = None):
    # The original compares text: any other value gives an empty list, not an error.
    return notes if done is None else [n for n in notes if str(n["done"]).lower() == done]


@app.get("/notes/{note_id}")
def show(note_id: str):
    # Text on purpose: the original answers 404, not 422, to an id that is not a number.
    note = next((n for n in notes if str(n["id"]) == note_id), None)
    return note or JSONResponse({"error": "not found"}, 404)


@app.post("/notes")
async def create(request: Request):
    if request.headers.get("x-api-key") != "demo-only":
        return JSONResponse({"error": "unauthorized"}, 401)
    body = await request.json()
    title = body.get("title") if isinstance(body, dict) else None
    title = title.strip() if isinstance(title, str) else ""
    if not title:
        return JSONResponse({"error": "title is required"}, 422)
    note = {"id": next(ids), "title": title, "done": False}
    notes.append(note)
    return JSONResponse(note, 201)


@app.get("/old-notes")
def old_notes():
    return RedirectResponse("/notes", 301)
