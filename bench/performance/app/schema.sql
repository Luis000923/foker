CREATE TABLE orders (id INT PRIMARY KEY, user_id INT REFERENCES users(id));
SELECT * FROM orders;
