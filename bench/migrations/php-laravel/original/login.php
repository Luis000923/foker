<?php
session_start();
include 'includes/db.php';
$error = '';
$username = isset($_POST['username']) ? trim($_POST['username']) : '';
if ($_SERVER['REQUEST_METHOD'] == 'POST') {
    $stmt = mysqli_prepare($db, 'SELECT id, username, password_hash, role FROM users WHERE username = ?');
    mysqli_stmt_bind_param($stmt, 's', $username);
    mysqli_stmt_execute($stmt);
    $user = mysqli_fetch_assoc(mysqli_stmt_get_result($stmt));
    if ($user && password_verify(isset($_POST['password']) ? $_POST['password'] : '', $user['password_hash'])) {
        session_regenerate_id(true);
        $_SESSION['user'] = $user['username'];
        $_SESSION['role'] = $user['role'];
        header('Location: /admin.php');
        exit;
    }
    $error = 'Usuario o contraseña incorrectos.';
}
$title = 'Entrar';
$description = 'Acceso del personal';
$canonical = '/login.php';
include 'includes/header.php';
?>
<h1>Entrar</h1>
<?php if ($error) { ?><p class="error"><?php echo h($error); ?></p><?php } ?>
<form method="post" action="/login.php">
<label>Usuario <input name="username" value="<?php echo h($username); ?>"></label>
<label>Contraseña <input type="password" name="password"></label>
<button>Entrar</button>
</form>
<?php include 'includes/footer.php'; ?>
