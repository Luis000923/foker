import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';

function Tasks() {
  const [tasks, setTasks] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [filter, setFilter] = useState('all');
  const [title, setTitle] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    fetch('/api/tasks.php')
      .then((response) => response.json())
      .then((data) => {
        setTasks(data);
        setLoaded(true);
      });
  }, []);

  const add = (event) => {
    event.preventDefault();
    const clean = title.trim();
    setError(clean ? '' : 'Escribe una tarea.');
    if (!clean) return;
    setTasks([...tasks, { id: Date.now(), title: clean, done: false }]);
    setTitle('');
  };
  const toggle = (id) => setTasks(tasks.map((t) => (t.id === id ? { ...t, done: !t.done } : t)));
  const open = tasks.filter((t) => !t.done).length;

  return (
    <>
      <form onSubmit={add}>
        <input name="title" placeholder="Nueva tarea" value={title} onChange={(e) => setTitle(e.target.value)} />
        <button type="submit">Añadir</button>
      </form>
      <p className="filters">
        <button type="button" data-filter="all" onClick={() => setFilter('all')}>
          Todas
        </button>
        <button type="button" data-filter="open" onClick={() => setFilter('open')}>
          Pendientes
        </button>
      </p>
      <ul>
        {tasks
          .filter((t) => filter === 'all' || !t.done)
          .map((t) => (
            <li key={t.id} className={t.done ? 'done' : ''}>
              <label>
                <input type="checkbox" checked={t.done} onChange={() => toggle(t.id)} />
                <span>{t.title}</span>
              </label>
            </li>
          ))}
      </ul>
      <p className="count">{loaded ? (open === 1 ? '1 pendiente' : `${open} pendientes`) : ''}</p>
      <p className="error" role="alert">
        {error}
      </p>
    </>
  );
}

createRoot(document.getElementById('tasks')).render(<Tasks />);
