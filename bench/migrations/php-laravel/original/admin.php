<?php
session_start();
if (!isset($_SESSION['user'])) {
    header('Location: /login.php');
    exit;
}
include 'includes/db.php';
$title = 'Préstamos';
$description = 'Panel de préstamos';
$canonical = '/admin.php';
if ($_SESSION['role'] != 'admin') {
    header('HTTP/1.1 403 Forbidden');
    include 'includes/header.php';
    echo '<h1>Sin permiso</h1><p>Solo el personal puede ver los préstamos.</p>';
    include 'includes/footer.php';
    exit;
}
$result = mysqli_query($db, 'SELECT loans.id, loans.reader, loans.email, books.title FROM loans JOIN books ON books.id = loans.book_id ORDER BY loans.id');
include 'includes/header.php';
?>
<h1>Préstamos</h1>
<p>Hola, <?php echo h($_SESSION['user']); ?></p>
<table>
<tr><th>Libro</th><th>Lector</th><th>Correo</th></tr>
<?php while ($loan = mysqli_fetch_assoc($result)) { ?>
<tr><td><?php echo h($loan['title']); ?></td><td><?php echo h($loan['reader']); ?></td><td><?php echo h($loan['email']); ?></td></tr>
<?php } ?>
</table>
<?php include 'includes/footer.php'; ?>
