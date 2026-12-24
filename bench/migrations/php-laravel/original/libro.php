<?php
session_start();
include 'includes/db.php';
$id = isset($_GET['id']) ? (int) $_GET['id'] : 0;
$book = mysqli_fetch_assoc(mysqli_query($db, 'SELECT * FROM books WHERE id = ' . $id));
if (!$book) {
    header('HTTP/1.1 404 Not Found');
    $title = 'No encontrado';
    $description = 'Libro no encontrado';
    $canonical = '/';
    include 'includes/header.php';
    echo '<h1>No encontrado</h1><p>Ese libro no existe.</p>';
    include 'includes/footer.php';
    exit;
}
$errors = array();
$reader = isset($_POST['reader']) ? trim($_POST['reader']) : '';
$email = isset($_POST['email']) ? trim($_POST['email']) : '';
if ($_SERVER['REQUEST_METHOD'] == 'POST') {
    if ($reader == '' || mb_strlen($reader) > 80) $errors[] = 'Escribe tu nombre.';
    if (!filter_var($email, FILTER_VALIDATE_EMAIL)) $errors[] = 'El correo no es válido.';
    if ($book['stock'] < 1) $errors[] = 'No quedan ejemplares.';
    if (!$errors) {
        $stmt = mysqli_prepare($db, 'INSERT INTO loans (book_id, reader, email) VALUES (?, ?, ?)');
        mysqli_stmt_bind_param($stmt, 'iss', $id, $reader, $email);
        mysqli_stmt_execute($stmt);
        mysqli_query($db, 'UPDATE books SET stock = stock - 1 WHERE id = ' . $id);
        header('Location: /libro.php?id=' . $id . '&ok=1');
        exit;
    }
}
$title = $book['title'];
$description = 'Libro de ' . $book['author'];
$canonical = '/libro.php?id=' . $id;
include 'includes/header.php';
?>
<h1><?php echo h($book['title']); ?></h1>
<p><?php echo h($book['author']); ?></p>
<p>Precio: <?php echo price($book['price']); ?>. Ejemplares: <?php echo $book['stock']; ?></p>
<?php if (isset($_GET['ok'])) { ?><p class="ok">Préstamo registrado.</p><?php } ?>
<?php foreach ($errors as $error) { ?><p class="error"><?php echo h($error); ?></p><?php } ?>
<form method="post" action="/libro.php?id=<?php echo $id; ?>">
<label>Nombre <input name="reader" value="<?php echo h($reader); ?>"></label>
<label>Correo <input name="email" value="<?php echo h($email); ?>"></label>
<button>Pedir prestado</button>
</form>
<?php include 'includes/footer.php'; ?>
