<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="utf-8">
<title><?php echo h($title); ?> · Biblioteca</title>
<meta name="description" content="<?php echo h($description); ?>">
<link rel="canonical" href="<?php echo h($canonical); ?>">
<link rel="stylesheet" href="/css/site.css">
</head>
<body>
<nav><a href="/">Libros</a> <?php if (isset($_SESSION['user'])) { ?><a href="/admin.php">Préstamos</a> <a href="/logout.php">Salir</a><?php } else { ?><a href="/login.php">Entrar</a><?php } ?></nav>
