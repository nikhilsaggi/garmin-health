CREATE TABLE rides (id TEXT PRIMARY KEY, date TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX rides_date ON rides (date);
