CREATE TABLE tools (id INTEGER PRIMARY KEY, name TEXT NOT NULL, units INTEGER NOT NULL, deposit_cents INTEGER NOT NULL, retired INTEGER NOT NULL DEFAULT 0);
CREATE TABLE loans (id INTEGER PRIMARY KEY, tool_id INTEGER NOT NULL REFERENCES tools(id), member TEXT NOT NULL, days INTEGER NOT NULL, returned INTEGER NOT NULL DEFAULT 0);
INSERT INTO tools (id, name, units, deposit_cents, retired) VALUES
  (1, 'Taladro', 2, 2500, 0), (2, 'Escalera <3 m>', 1, 1050, 0), (3, 'Sierra vieja', 1, 900, 1), (4, 'Nivel láser', 0, 4000, 0);
INSERT INTO loans (tool_id, member, days, returned) VALUES (1, 'SOC-0007', 3, 0), (1, 'SOC-0009', 2, 1);
