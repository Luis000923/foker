-- Synthetic data with the values that differ between engines: ENUM, booleans as numbers, unsigned, text without case.
CREATE TABLE members (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  email VARCHAR(120) NOT NULL UNIQUE,
  name VARCHAR(80) NOT NULL,
  plan ENUM('free','pro') NOT NULL DEFAULT 'free',
  active TINYINT(1) NOT NULL DEFAULT 1,
  balance DECIMAL(10,2) NOT NULL DEFAULT 0.00,
  joined DATE NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

CREATE TABLE payments (
  id INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  member_id INT UNSIGNED NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  note VARCHAR(200) NULL,
  CONSTRAINT payments_member FOREIGN KEY (member_id) REFERENCES members (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;

INSERT INTO members (id, email, name, plan, active, balance, joined) VALUES
  (1, 'Ana@example.test', 'Ana Ñandú', 'pro', 1, 10.50, '2024-02-29'),
  (2, 'bo@example.test', 'Bo "el\\la"', 'free', 0, 0.00, NULL),
  (7, 'zoe@example.test', 'Zoë 😀', 'free', 1, 99999999.99, '1999-12-31');
INSERT INTO payments (id, member_id, amount, note) VALUES
  (1, 1, 10.50, ''), (2, 7, 0.01, NULL), (5, 7, 3.30, 'two\nlines\tand a tab');
