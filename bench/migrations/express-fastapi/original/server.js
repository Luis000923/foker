const express = require('express');

const app = express();
app.use(express.json());

const notes = [
  { id: 1, title: 'Comprar café', done: false },
  { id: 2, title: 'Llamar', done: true },
];
let next = 3;

app.get('/notes', (req, res) => {
  const { done } = req.query;
  res.json(done === undefined ? notes : notes.filter((n) => String(n.done) === done));
});

app.get('/notes/:id', (req, res) => {
  const note = notes.find((n) => n.id === Number(req.params.id));
  if (!note) return res.status(404).json({ error: 'not found' });
  res.json(note);
});

app.post('/notes', (req, res) => {
  if (req.get('x-api-key') !== 'demo-only') return res.status(401).json({ error: 'unauthorized' });
  const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
  if (!title) return res.status(422).json({ error: 'title is required' });
  const note = { id: next++, title, done: false };
  notes.push(note);
  res.status(201).json(note);
});

app.get('/old-notes', (req, res) => res.redirect(301, '/notes'));

app.listen(Number(process.env.PORT), '127.0.0.1');
