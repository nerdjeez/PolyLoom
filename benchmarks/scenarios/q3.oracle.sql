-- Oracle Q3 (ground truth DuckDB; view customer/orders/lineitem/part/customer_ext/order_ext/profiles/stocks)
SELECT
  c.c_custkey       AS "customer.customer_id",
  ce.segment        AS "customer.segment",
  pr.tier           AS "customer.tier",
  o.o_orderkey      AS "order.order_id",
  oe.status         AS "order.status",
  l.l_linenumber    AS "lineitem.line_number",
  l.l_partkey       AS "lineitem.part_id",
  p.p_name          AS "part.name",
  p.p_brand         AS "part.brand",
  l.l_quantity      AS "lineitem.quantity",
  l.l_extendedprice AS "lineitem.extended_price",
  st.stock          AS "part.stock"
FROM orders o
JOIN customer c      ON c.c_custkey = o.o_custkey
JOIN customer_ext ce ON ce.customer_id = c.c_custkey
JOIN order_ext oe    ON oe.order_id = o.o_orderkey
JOIN lineitem l      ON l.l_orderkey = o.o_orderkey
JOIN part p          ON p.p_partkey = l.l_partkey
JOIN profiles pr     ON pr.customer_id = c.c_custkey
JOIN stocks st       ON st.part_id = l.l_partkey
WHERE o.o_totalprice > 300000
  AND ce.segment = 'retail'
  AND l.l_quantity <= 5
ORDER BY o.o_orderkey ASC, l.l_linenumber ASC, l.l_partkey ASC
LIMIT 100;
