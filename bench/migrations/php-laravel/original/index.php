<?php
session_start();
include 'includes/db.php';
$title = 'Libros';
$description = 'Catálogo de la biblioteca';
$canonical = '/';
$q = isset($_GET['q']) ? trim($_GET['q']) : '';
if ($q != '') {
    $like = '%' . $q . '%';
    $stmt = mysqli_prepare($db, 'SELECT id, title, author, price FROM books WHERE title LIKE ? OR author LIKE ? ORDER BY title, id');
    mysqli_stmt_bind_param($stmt, 'ss', $like, $like);
    mysqli_stmt_execute($stmt);
    $result = mysqli_stmt_get_result($stmt);
} else {
    $result = mysqli_query($db, 'SELECT id, title, author, price FROM books ORDER BY title, id');
}
include 'includes/header.php';
?>
<h1>Libros</h1>
<form method="get" action="/"><input name="q" value="<?php echo h($q); ?>"><button>Buscar</button></form>
<ul>
<?php while ($book = mysqli_fetch_assoc($result)) { ?>
<li><a href="/libro.php?id=<?php echo $book['id']; ?>"><?php echo h($book['title']); ?></a>, <?php echo h($book['author']); ?>: <?php echo price($book['price']); ?></li>
<?php } ?>
</ul>
<?php if (mysqli_num_rows($result) == 0) { ?><p>No hay resultados para «<?php echo h($q); ?>»</p><?php } ?>
<?php include 'includes/footer.php'; ?>
