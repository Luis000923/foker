<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>Tareas</title>
<meta name="description" content="Lista de tareas">
<script src="/js/jquery-3.7.1.min.js"></script>
<script src="/js/tasks.js"></script>
</head>
<body>
<h1>Tareas</h1>
<p>Página servida por PHP: <?php echo count(json_decode(file_get_contents(__DIR__ . '/api/tasks.json'))); ?> tareas de ejemplo</p>
<div id="tasks"></div>
</body>
</html>
