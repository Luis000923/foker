<?php
require 'lib/db.php';
$st = db()->prepare('SELECT * FROM tools WHERE id = ? AND retired = 0');
$st->execute([(int) ($_GET['id'] ?? 0)]);
$tool = $st->fetch(PDO::FETCH_ASSOC);
if (!$tool) {
    http_response_code(404);
    exit('<!doctype html><title>No encontrada</title><h1>No encontrada</h1>');
}
$st = db()->prepare('SELECT COUNT(*) FROM loans WHERE tool_id = ? AND returned = 0');
$st->execute([$tool['id']]);
$free = $tool['units'] - (int) $st->fetchColumn();
$errors = [];
$done = null;
if ($_SERVER['REQUEST_METHOD'] === 'POST') {
    $member = strtoupper(trim($_POST['member'] ?? ''));
    $days = (int) ($_POST['days'] ?? 0);
    if (!preg_match('/^SOC-\d{4}$/', $member)) {
        $errors[] = 'El carné no es válido.';
    }
    if ($days < 1 || $days > 14) {
        $errors[] = 'Entre 1 y 14 días.';
    }
    if ($free < 1) {
        $errors[] = 'No quedan unidades.';
    }
    if (!$errors) {
        // More than a week pays half as much again, rounded up to the next ten cents.
        $deposit = $days > 7 ? (int) (ceil($tool['deposit_cents'] * 1.5 / 10) * 10) : (int) $tool['deposit_cents'];
        db()->prepare('INSERT INTO loans (tool_id, member, days) VALUES (?, ?, ?)')->execute([$tool['id'], $member, $days]);
        $done = $deposit;
        $free--;
    } else {
        http_response_code(422);
    }
}
?>
<!doctype html>
<html lang="es"><head><title><?= h($tool['name']) ?> · Préstamo</title></head><body>
<h1><?= h($tool['name']) ?></h1>
<p>Libres: <?= $free ?></p>
<?php foreach ($errors as $e): ?><p class="error"><?= h($e) ?></p><?php endforeach ?>
<?php if ($done !== null): ?><p>Préstamo anotado para <?= h($member) ?>. Fianza: <?= number_format($done / 100, 2, ',', '.') ?> €</p><?php endif ?>
<form method="post" action="tool.php?id=<?= $tool['id'] ?>">
  <input name="member" value="<?= h($_POST['member'] ?? '') ?>"><input name="days" type="number" value="<?= h($_POST['days'] ?? '1') ?>">
  <button>Pedir</button>
</form>
</body></html>
