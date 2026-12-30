-- MIGRATE create_orders
CREATE TABLE orders (
    id BIGINT PRIMARY KEY,
    customer TEXT NOT NULL,
    note TEXT,
    tags TEXT[],
    total DECIMAL(10,2),
    placed_at TIMESTAMP,
    receipt JSON
);

-- MIGRATE create_status
CREATE TYPE order_status AS ENUM ('open', 'paid');

-- TESTDATA orders
INSERT INTO orders (id, customer, receipt) VALUES
    (100, 'Ceren', '{"number": 1, "coupon": "YAZ", "paid": true, "lines": [{"sku": "A1", "price": 5.5}, {"sku": "B2", "price": 7, "discount": 2}], "prices": {"red": 1}}'),
    (101, 'Deniz', '{"number": 2, "paid": false, "lines": [], "prices": {"blue": 2, "green": 3}}');

-- EXEC insert_order
@set id = 1
@set customer = 'Ayse'
@set note = null
@set tags = ['gift']
@set placed_at = '2026-01-02 03:04:05'
@set receipt = '{"number": 3, "paid": true, "lines": [], "prices": {}}'
INSERT INTO orders (id, customer, note, tags, total, placed_at, receipt)
VALUES (${id}, ${customer}, ${note}, ${tags}, 12.50, ${placed_at}, ${receipt});

/* QUERY get_order :one
result:
  note: null
  tags: null
  placed_at: null
*/
@set id = 1
SELECT id, customer, note, tags, total, placed_at FROM orders WHERE id = ${id};

-- QUERY count_orders :one :pluck
SELECT count(*) FROM orders;

/* QUERY receipts
result:
  receipt.prices: MAP
*/
SELECT id, receipt FROM orders ORDER BY id;

-- QUERY total_quantity :one :pluck
SELECT sum(id) FROM orders;

/* QUERY exact_total :one :pluck
result:
  total: HUGEINT
*/
SELECT sum(id) AS total FROM orders;

-- QUERY same_twice :one :pluck
@set word = 'a'
@set other = 'b'
SELECT ${word} || ${other} || ${word} AS text;

/* QUERY nested :one
result:
  address.geo.lon: null
  lines[]: null
  floors[].note: null
*/
SELECT
    {'city': 'Izmir', 'geo': {'lat': 38.4::DOUBLE, 'lon': NULL::DOUBLE}} AS address,
    [{'sku': 'A1', 'quantity': 2}, NULL] AS lines,
    MAP {'red': [1, 2]} AS sizes,
    [[1], [2, 3]] AS grid,
    [1, 2, 3]::INTEGER[3] AS fixed,
    MAP {'home': {'floor': 3, 'note': NULL::VARCHAR}} AS floors;

/* QUERY scalars :one
result:
  huge: HUGEINT
*/
SELECT
    true AS flag, 1::TINYINT AS i8, 2::SMALLINT AS i16, 3::INTEGER AS i32, 4::BIGINT AS i64,
    5::UTINYINT AS u8, 6::USMALLINT AS u16, 7::UINTEGER AS u32, 18446744073709551615::UBIGINT AS u64,
    170141183460469231731687303715884105727::HUGEINT AS huge, 9::UHUGEINT AS uhuge, 10::BIGNUM AS big_number,
    1.5::FLOAT AS f32, 2.5::DOUBLE AS f64, 1.50::DECIMAL(5,2) AS price, 'x' AS text, 'ab'::BLOB AS bytes, '101'::BIT AS bits,
    DATE '2026-01-02' AS day, TIME '01:02:03' AS clock, TIMETZ '01:02:03+00' AS clock_tz,
    TIMESTAMP '2026-01-02 03:04:05' AS at, TIMESTAMPTZ '2026-01-02 03:04:05+00' AS at_tz,
    TIMESTAMP_S '2026-01-02 03:04:05' AS at_s, TIMESTAMP_MS '2026-01-02 03:04:05' AS at_ms, TIMESTAMP_NS '2026-01-02 03:04:05' AS at_ns,
    INTERVAL 1 DAY AS span, '00000000-0000-0000-0000-000000000001'::UUID AS user_id,
    ['00000000-0000-0000-0000-000000000002'::UUID] AS ids, 'paid'::order_status AS status,
    union_value(num := 2) AS choice;

-- QUERY read_events
@set path = 'tests/test-go-events.csv'
SELECT * FROM read_csv(${path});

-- QUERY source_events
SELECT name FROM read_csv(${sources_events});

-- EXEC find_user
@set user_id = '00000000-0000-0000-0000-000000000001'
SELECT ${user_id}::UUID;

-- QUERY optional_filter :pluck
@set customers = null
@set minimum = null
SELECT customer FROM orders
WHERE (${customers}::VARCHAR[] IS NULL OR list_contains(${customers}::VARCHAR[], customer))
  AND (${minimum}::HUGEINT IS NULL OR id >= ${minimum}::HUGEINT)
ORDER BY id;

-- QUERY backtick :one :pluck
SELECT '`' AS tick;
