-- Synthetic data. The password of the demo account is "demo-only".
CREATE TABLE users (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  username VARCHAR(40) NOT NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('admin','reader') NOT NULL DEFAULT 'reader'
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE books (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  title VARCHAR(120) NOT NULL,
  author VARCHAR(80) NOT NULL,
  price DECIMAL(8,2) NOT NULL,
  stock INT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE loans (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  book_id INT UNSIGNED NOT NULL,
  reader VARCHAR(80) NOT NULL,
  email VARCHAR(120) NOT NULL,
  CONSTRAINT loans_book FOREIGN KEY (book_id) REFERENCES books (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO users (username, password_hash, role) VALUES
  ('admin', '@ADMIN_HASH@', 'admin'),
  ('lector', '@ADMIN_HASH@', 'reader');
INSERT INTO books (title, author, price, stock) VALUES
  ('Árboles y raíces', 'Autora de prueba', 12.50, 3),
  ('Mapas <antiguos> & rutas', 'Synthetic Author', 8.00, 1),
  ('Sin existencias', 'Nobody', 20.00, 0);
