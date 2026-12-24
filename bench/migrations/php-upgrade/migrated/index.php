<?php
require 'functions.php';
$rows = by_price(read_prices('prices.csv'));
$client = clean(isset($_POST['client']) ? $_POST['client'] : '');
$quantities = isset($_POST['q']) ? $_POST['q'] : array();
?>
<!DOCTYPE html>
<html lang="es">
<head><meta charset="utf-8"><title>Precios</title></head>
<body>
<h1>Precios</h1>
<form method="post" action="/">
<input name="client" value="<?php echo htmlspecialchars($client, ENT_QUOTES, 'UTF-8'); ?>">
<?php foreach ($rows as $code => $row) { ?>
<p><?php echo initial($code); ?> · <?php echo $row['name']; ?>: <?php echo number_format($row['price'], 2, ',', '.'); ?> <input name="q[<?php echo $code; ?>]" value="0"></p>
<?php } ?>
<button>Calcular</button>
</form>
<?php if ($client != '') { ?><p>Total de <?php echo htmlspecialchars($client, ENT_QUOTES, 'UTF-8'); ?>: <?php echo number_format(total($rows, $quantities), 2, ',', '.'); ?></p><?php } ?>
</body>
</html>
