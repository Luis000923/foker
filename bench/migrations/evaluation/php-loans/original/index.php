<?php
require 'lib/db.php';
$q = trim($_GET['q'] ?? '');
$st = db()->prepare("SELECT t.*, t.units - (SELECT COUNT(*) FROM loans l WHERE l.tool_id = t.id AND l.returned = 0) AS free
  FROM tools t WHERE t.retired = 0 AND t.name LIKE ? ORDER BY t.name");
$st->execute(['%' . $q . '%']);
$rows = $st->fetchAll(PDO::FETCH_ASSOC);
?>
<!doctype html>
<html lang="es"><head><title>Préstamo de herramientas</title></head><body>
<h1>Herramientas</h1>
<form action="index.php" method="get"><input name="q" value="<?= h($q) ?>"><button>Buscar</button></form>
<?php if (!$rows): ?><p>No hay herramientas para «<?= h($q) ?>».</p><?php endif ?>
<ul>
<?php foreach ($rows as $r): ?>
  <li><a href="tool.php?id=<?= $r['id'] ?>"><?= h($r['name']) ?></a> <?= $r['free'] > 0 ? $r['free'] . ' libres' : 'Agotada' ?></li>
<?php endforeach ?>
</ul>
</body></html>
