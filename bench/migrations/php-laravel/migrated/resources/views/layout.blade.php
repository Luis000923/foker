<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<title>@yield('title') · Biblioteca</title>
<meta name="description" content="@yield('description')">
<link rel="canonical" href="@yield('canonical')">
<link rel="stylesheet" href="/css/site.css">
</head>
<body>
<nav><a href="/">Libros</a> @if (session('user')) <a href="/prestamos">Préstamos</a> <a href="/salir">Salir</a> @else <a href="/entrar">Entrar</a> @endif</nav>
@yield('content')
<footer>Biblioteca de prueba</footer>
</body>
</html>
